//! The harnesses that the app runs headless for a question, harness.ts of Electron: their programs, their arguments and
//! the processes, see docs/design/agent_integration.md.

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use crate::readers::{create_reader, Harness, HarnessReader, ReaderSink};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::watch;

/// The folder in the folder of a workbook that Claude Code may write: it writes the texts of scripts there and passes
/// them with `--file`. Emptied at the start of every turn
pub const INPUT_FOLDER: &str = "input";

/// The stderr of a harness is kept for its error, up to this many bytes
const STDERR_LIMIT: usize = 16 * 1024;
/// How long a stopped harness may take before its process group is killed
pub const KILL_GRACE: Duration = Duration::from_millis(3000);
/// How long the output of a harness that exited may stay open
const OUTPUT_DRAIN: Duration = Duration::from_millis(2000);
/// Marks the PATH in the output of a login shell, an interactive shell may print a greeting
const PATH_MARKER: &str = "__DASHQL_PATH__";
const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_millis(5000);

/// The arguments of a run of a harness after its program. The prompt is one argument after `--`, never a shell word,
/// and a prompt that starts with `-` stays the prompt.
/// - `session` resumes the session of the harness that the last question of the workbook left
/// - `guide` is the system prompt of Claude Code: the guide of DashQL, which outranks the CLAUDE.md files of the user
pub fn harness_args(harness: Harness, prompt: &str, session: Option<&str>, guide: &str) -> Vec<String> {
    let strings = |list: &[&str]| list.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
    let (mut args, resume) = match harness {
        Harness::Claude => {
            let mut args =
                strings(&["-p", "--output-format", "stream-json", "--verbose", "--append-system-prompt", guide]);
            // `dashql` and the files of the input folder without asking, anything else is refused: -p never asks
            args.extend(strings(&["--allowedTools", "Bash(dashql:*)"]));
            args.extend([format!("Write(./{INPUT_FOLDER}/*)"), format!("Edit(./{INPUT_FOLDER}/*)")]);
            (args, "--resume")
        }
        // The sandbox of Codex keeps a command off loopback without network access, `dashql` calls the app there
        Harness::Codex => (
            strings(&[
                "exec",
                "--json",
                "--skip-git-repo-check",
                "--sandbox",
                "workspace-write",
                "-c",
                "sandbox_workspace_write.network_access=true",
            ]),
            "resume",
        ),
        // The opencode.json of the folder allows only `dashql`
        Harness::Opencode => (strings(&["run", "--format", "json"]), "--session"),
    };
    if let Some(session) = session {
        args.extend([resume.to_string(), session.to_string()]);
    }
    args.extend(["--".to_string(), prompt.to_string()]);
    args
}

fn is_executable(file: &Path) -> bool {
    std::fs::metadata(file).is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

/// The file that a program resolves to on a PATH, None if there is none
pub fn resolve_program(program: &str, search_path: &str) -> Option<PathBuf> {
    if program.contains('/') {
        return is_executable(Path::new(program)).then(|| PathBuf::from(program));
    }
    search_path
        .split(':')
        .filter(|dir| !dir.is_empty())
        .map(|dir| Path::new(dir).join(program))
        .find(|file| is_executable(file))
}

/// The PATH of the login shell of the user. An app started from the Finder or at login gets the minimal PATH of
/// launchd, without Homebrew, nvm or ~/.local/bin, where the harnesses are. Falls back to the PATH of the environment
pub async fn resolve_login_shell_path(env: &HashMap<String, String>) -> String {
    let fallback = env.get("PATH").cloned().unwrap_or_default();
    let Some(shell) = env.get("SHELL").filter(|shell| !shell.is_empty()) else { return fallback };
    let child = Command::new(shell)
        .arg("-ilc")
        .arg(format!("printf '{PATH_MARKER}%s{PATH_MARKER}' \"$PATH\""))
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn();
    let Ok(child) = child else { return fallback };
    let Ok(Ok(output)) = tokio::time::timeout(LOGIN_SHELL_TIMEOUT, child.wait_with_output()).await else {
        return fallback;
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    let found = stdout.split(PATH_MARKER).nth(1).map(str::trim).unwrap_or_default();
    if output.status.success() && !found.is_empty() {
        found.to_string()
    } else {
        fallback
    }
}

/// How a run ended: the final message of the agent, the error of a failed run, and whether it was stopped
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunOutcome {
    pub message: String,
    pub error: Option<String>,
    pub stopped: bool,
}

/// What a run of a harness gets
pub struct HarnessSpawn {
    pub harness: Harness,
    /// The absolute path of the program
    pub program: PathBuf,
    pub args: Vec<String>,
    /// The folder of the workbook, the working folder of the run
    pub cwd: PathBuf,
    /// The whole environment of the run
    pub env: HashMap<String, String>,
    pub sink: Box<dyn ReaderSink + Send>,
    /// The grace before SIGKILL
    pub kill_grace: Duration,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The reader of a run with its sink and the start of a line that the output split
struct Lines {
    reader: Box<dyn HarnessReader>,
    sink: Box<dyn ReaderSink + Send>,
    pending: Vec<u8>,
}

impl Lines {
    fn line(&mut self, line: &[u8]) {
        let line = String::from_utf8_lossy(line.strip_suffix(b"\r").unwrap_or(line));
        self.reader.line(&line, self.sink.as_mut());
    }

    /// Read the complete lines of a chunk, keep the rest. A line is decoded whole, a character that two chunks split
    /// stays intact
    fn chunk(&mut self, chunk: &[u8]) {
        self.pending.extend_from_slice(chunk);
        while let Some(end) = self.pending.iter().position(|&byte| byte == b'\n') {
            let line: Vec<u8> = self.pending.drain(..=end).collect();
            self.line(line.get(..end).unwrap_or_default());
        }
    }

    fn finish(&mut self) {
        let rest = std::mem::take(&mut self.pending);
        if !rest.is_empty() {
            self.line(&rest);
        }
    }
}

/// Send a signal to the process group of the harness, the commands of its agent included
fn signal_group(pid: u32, signal: libc::c_int) {
    let Ok(pid) = libc::pid_t::try_from(pid) else { return };
    // SAFETY: killpg takes plain integers, the group is the one of the harness, which leads it
    unsafe {
        libc::killpg(pid, signal);
    }
}

/// The state of a run that stop shares with the process
struct RunState {
    pid: Option<u32>,
    stopped: AtomicBool,
    exited: AtomicBool,
    kill_grace: Duration,
}

/// A run of a harness
pub struct HarnessRun {
    state: Arc<RunState>,
    done: watch::Receiver<Option<RunOutcome>>,
}

impl HarnessRun {
    /// Resolves once the process exited and its output is read
    pub async fn done(&self) -> RunOutcome {
        let mut done = self.done.clone();
        let outcome = done.wait_for(Option::is_some).await.ok().and_then(|outcome| outcome.clone());
        outcome.unwrap_or_else(|| lost(&self.state))
    }

    /// Stop the process and everything it started: SIGTERM to its process group, SIGKILL after the grace
    pub fn stop(&self) {
        let state = &self.state;
        if state.exited.load(Ordering::SeqCst) || state.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(pid) = state.pid else { return };
        signal_group(pid, libc::SIGTERM);
        let state = state.clone();
        tokio::spawn(async move {
            tokio::time::sleep(state.kill_grace).await;
            if !state.exited.load(Ordering::SeqCst) {
                signal_group(pid, libc::SIGKILL);
            }
        });
    }
}

fn lost(state: &RunState) -> RunOutcome {
    RunOutcome {
        message: String::new(),
        error: Some("The run of the harness was lost".into()),
        stopped: state.stopped.load(Ordering::SeqCst),
    }
}

/// Read a stream into the lines of a run
async fn read_lines(mut stream: impl AsyncRead + Unpin, lines: Arc<Mutex<Lines>>) {
    let mut buffer = vec![0u8; 64 * 1024];
    while let Ok(read) = stream.read(&mut buffer).await {
        let Some(chunk) = buffer.get(..read).filter(|chunk| !chunk.is_empty()) else { break };
        lock(&lines).chunk(chunk);
    }
}

/// Read a stream and keep its end
async fn read_tail(mut stream: impl AsyncRead + Unpin, tail: Arc<Mutex<Vec<u8>>>) {
    let mut buffer = vec![0u8; 16 * 1024];
    while let Ok(read) = stream.read(&mut buffer).await {
        let Some(chunk) = buffer.get(..read).filter(|chunk| !chunk.is_empty()) else { break };
        let mut tail = lock(&tail);
        tail.extend_from_slice(chunk);
        let excess = tail.len().saturating_sub(STDERR_LIMIT);
        tail.drain(..excess);
    }
}

/// Start a run of a harness in its own process group, with stdin closed. Needs a runtime of tokio
pub fn spawn_harness(options: HarnessSpawn) -> HarnessRun {
    let program = options.program.display().to_string();
    let reader = create_reader(options.harness, &options.cwd);
    let lines = Arc::new(Mutex::new(Lines { reader, sink: options.sink, pending: Vec::new() }));
    let (sender, done) = watch::channel(None);
    let spawned = Command::new(&options.program)
        .args(&options.args)
        .current_dir(&options.cwd)
        .env_clear()
        .envs(&options.env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => {
            let _ = sender.send(Some(RunOutcome {
                message: String::new(),
                error: Some(format!("Cannot start {program}: {error}")),
                stopped: false,
            }));
            let state = RunState {
                pid: None,
                stopped: AtomicBool::new(false),
                exited: AtomicBool::new(true),
                kill_grace: options.kill_grace,
            };
            return HarnessRun { state: Arc::new(state), done };
        }
    };
    let state = Arc::new(RunState {
        pid: child.id(),
        stopped: AtomicBool::new(false),
        exited: AtomicBool::new(false),
        kill_grace: options.kill_grace,
    });
    let stderr = Arc::new(Mutex::new(Vec::new()));
    let readers = [
        child.stdout.take().map(|stdout| tokio::spawn(read_lines(stdout, lines.clone()))),
        child.stderr.take().map(|stream| tokio::spawn(read_tail(stream, stderr.clone()))),
    ];
    let run_state = state.clone();
    tokio::spawn(async move {
        let status = child.wait().await;
        run_state.exited.store(true, Ordering::SeqCst);
        // A command that the agent left running in the background may hold the output open, the run ends anyway
        let deadline = tokio::time::Instant::now() + OUTPUT_DRAIN;
        for reader in readers.into_iter().flatten() {
            let abort = reader.abort_handle();
            if tokio::time::timeout_at(deadline, reader).await.is_err() {
                abort.abort();
            }
        }
        let stopped = run_state.stopped.load(Ordering::SeqCst);
        let outcome = match status {
            Err(error) => {
                RunOutcome { message: String::new(), error: Some(format!("Cannot run {program}: {error}")), stopped }
            }
            Ok(status) => {
                let stderr = String::from_utf8_lossy(&lock(&stderr)).into_owned();
                let mut lines = lock(&lines);
                lines.finish();
                let outcome = lines.reader.finish(status.code(), &stderr);
                RunOutcome { message: outcome.message, error: outcome.error, stopped }
            }
        };
        let _ = sender.send(Some(outcome));
    });
    HarnessRun { state, done }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|arg| arg.to_string()).collect()
    }

    #[test]
    fn the_prompt_is_one_argument_after_the_dashes() {
        let prompt = "say \"hi\"; rm -rf /";
        assert_eq!(
            harness_args(Harness::Codex, prompt, None, "g"),
            args(&[
                "exec",
                "--json",
                "--skip-git-repo-check",
                "--sandbox",
                "workspace-write",
                "-c",
                "sandbox_workspace_write.network_access=true",
                "--",
                prompt
            ])
        );
        // A prompt that looks like an option stays the prompt
        assert_eq!(
            harness_args(Harness::Opencode, "--help", None, "g"),
            args(&["run", "--format", "json", "--", "--help"])
        );
    }

    #[test]
    fn resume_the_session_and_give_claude_code_the_guide_and_its_tools() {
        assert_eq!(
            harness_args(Harness::Claude, "next", Some("c-1"), "the guide"),
            args(&[
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                "--append-system-prompt",
                "the guide",
                "--allowedTools",
                "Bash(dashql:*)",
                "Write(./input/*)",
                "Edit(./input/*)",
                "--resume",
                "c-1",
                "--",
                "next"
            ])
        );
        let codex = harness_args(Harness::Codex, "next", Some("t-1"), "g");
        assert_eq!(codex.get(codex.len() - 4..), Some(&args(&["resume", "t-1", "--", "next"])[..]));
        assert_eq!(
            harness_args(Harness::Opencode, "next", Some("ses_1"), "g"),
            args(&["run", "--format", "json", "--session", "ses_1", "--", "next"])
        );
    }
}
