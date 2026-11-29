//! The host of the agents, agent_host.ts of Electron: the turns of the questions, the folders of the workbooks, the
//! calls of the agents to the page, the conversations that the page keeps.

use std::collections::HashMap;
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::readers::{is_plumbing_step, AgentEvent, Harness, ReaderSink};
use serde::Serialize;
use serde_json::{json, Map, Value};
use tokio::sync::watch;

use crate::harness::{
    harness_args, resolve_login_shell_path, resolve_program, spawn_harness, HarnessRun, HarnessSpawn, INPUT_FOLDER,
    KILL_GRACE,
};
use crate::server::{AgentServer, CallHandler, CallPart, CallRequest, CallWriter};

/// A call of a `dashql` command as the page gets it
#[derive(Clone, Debug, PartialEq)]
pub struct AgentCall {
    pub call_id: u64,
    pub request: CallRequest,
}

impl AgentCall {
    /// `{ callId, workbookId, command, args, input }`
    pub fn to_json(&self) -> Value {
        json!({
            "callId": self.call_id,
            "workbookId": self.request.workbook_id,
            "command": self.request.command,
            "args": self.request.args,
            "input": self.request.input,
        })
    }
}

/// The page that asked a question: it gets the events of the turn and answers the calls of its agent. Pages are the
/// same if their Arcs are
pub trait AgentPage: Send + Sync + 'static {
    fn event(&self, workbook_id: &str, event: &AgentEvent);
    fn call(&self, call: &AgentCall);
    fn cancel_call(&self, call_id: u64);
}

fn same_page(a: &Arc<dyn AgentPage>, b: &Arc<dyn AgentPage>) -> bool {
    std::ptr::addr_eq(Arc::as_ptr(a), Arc::as_ptr(b))
}

/// A question as the page asks it: the prompt that the harness gets
#[derive(Clone, Debug)]
pub struct AgentQuestion {
    pub workbook_id: String,
    /// The id of the harness, `claude`, `codex` or `opencode`
    pub harness: String,
    pub prompt: String,
}

pub struct AgentHostOptions {
    /// The folder of the agents, `<data>/DashQL/agent`
    pub root: PathBuf,
    /// The `dashql` command that the agents call
    pub dashql_binary: PathBuf,
    /// The environment of the harnesses
    pub env: HashMap<String, String>,
    /// The PATH that the harnesses are found on and that they get after the folder of `dashql`, the PATH of the login
    /// shell if None
    pub search_path: Option<String>,
    /// The grace before a stopped harness is killed
    pub kill_grace: Duration,
}

impl AgentHostOptions {
    pub fn new(root: PathBuf, dashql_binary: PathBuf) -> AgentHostOptions {
        AgentHostOptions {
            root,
            dashql_binary,
            env: std::env::vars().collect(),
            search_path: None,
            kill_grace: KILL_GRACE,
        }
    }
}

/// The files that a page may write into the folder of a workbook
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileKind {
    Chart,
    Result,
}

impl FileKind {
    pub fn parse(kind: &str) -> Option<FileKind> {
        match kind {
            "chart" => Some(FileKind::Chart),
            "result" => Some(FileKind::Result),
            _ => None,
        }
    }

    fn folder(self) -> &'static str {
        match self {
            FileKind::Chart => "charts",
            FileKind::Result => "results",
        }
    }
}

/// The longest question
const MAX_PROMPT_BYTES: usize = 1024 * 1024;
/// The largest conversation that the page keeps in the folder of a workbook
const MAX_CONVERSATION_BYTES: usize = 4 * 1024 * 1024;
/// The file of the conversation as the page shows it, next to the sessions of the harnesses in state.json
const CONVERSATION_FILE: &str = "conversation.json";
/// How long `dashql guide` may take
const GUIDE_TIMEOUT: Duration = Duration::from_secs(10);
/// The longest guide
const MAX_GUIDE_BYTES: usize = 4 * 1024 * 1024;

/// opencode may only run `dashql`, the last matching rule wins
const OPENCODE_CONFIG: &str = r#"{
    "$schema": "https://opencode.ai/config.json",
    "permission": {
        "edit": "deny",
        "webfetch": "deny",
        "bash": {
            "*": "deny",
            "dashql *": "allow"
        }
    }
}
"#;

/// An id that starts with an ASCII letter or digit (or one of `first`), then up to `max - 1` of those or of `rest`
fn id_like(text: &str, first: &str, rest: &str, max: usize) -> bool {
    let mut chars = text.chars();
    let Some(head) = chars.next() else { return false };
    text.len() <= max
        && (head.is_ascii_alphanumeric() || first.contains(head))
        && chars.all(|c| c.is_ascii_alphanumeric() || first.contains(c) || rest.contains(c))
}

/// The ids of workbooks that name a folder, the ids of the app are UUIDs: `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`
fn is_workbook_id(id: &str) -> bool {
    id_like(id, "", "_-", 128)
}

/// The names of the files that a page writes: `^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,254}$`
fn is_file_name(name: &str) -> bool {
    id_like(name, "_", ".@-", 255) && !name.contains("..")
}

/// The ids of sessions of the harnesses that a state file may hold, a session becomes an argument:
/// `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$`
fn is_session_id(id: &str) -> bool {
    id_like(id, "", "_.:-", 256)
}

/// A text as a word of a POSIX shell
fn shell_word(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

/// JSON as `JSON.stringify(value, null, 4)`
fn pretty(value: &impl Serialize) -> String {
    let mut out = Vec::new();
    let mut serializer =
        serde_json::Serializer::with_formatter(&mut out, serde_json::ser::PrettyFormatter::with_indent(b"    "));
    let _ = value.serialize(&mut serializer);
    String::from_utf8_lossy(&out).into_owned()
}

fn write_with_mode(file: &Path, data: &[u8], mode: u32) -> std::io::Result<()> {
    let mut opened = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(mode).open(file)?;
    opened.write_all(data)?;
    drop(opened);
    // The mode of a file that was there before
    std::fs::set_permissions(file, std::fs::Permissions::from_mode(mode))
}

/// Write a file through a temporary file beside it, readers see the old or the new content
fn write_atomically(target: &Path, data: &[u8], mode: u32) -> std::io::Result<()> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let (Some(dir), Some(name)) = (target.parent(), target.file_name()) else {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "no file name"));
    };
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
    let unique = COUNTER.fetch_add(1, Ordering::SeqCst);
    let temporary = dir.join(format!(".{}.{}.{nanos:x}.{unique}.tmp", name.to_string_lossy(), std::process::id()));
    let written = (|| {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(&temporary)?;
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, target)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    written
}

fn remove_folder(folder: &Path) -> std::io::Result<()> {
    match std::fs::remove_dir_all(folder) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Run blocking work, the file system, off the threads of the runtime
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

/// The sessions of the harnesses in state.json of the folder of a workbook, which the next question resumes
fn read_sessions(folder: &Path) -> Map<String, Value> {
    let Ok(text) = std::fs::read_to_string(folder.join("state.json")) else { return Map::new() };
    let Ok(Value::Object(mut state)) = serde_json::from_str::<Value>(&text) else { return Map::new() };
    let Some(Value::Object(sessions)) = state.remove("sessions") else { return Map::new() };
    sessions
        .into_iter()
        .filter(|(harness, id)| Harness::parse(harness).is_some() && id.as_str().is_some_and(is_session_id))
        .collect()
}

fn write_session(folder: &Path, harness: Harness, id: Option<&str>) -> std::io::Result<()> {
    let mut sessions = read_sessions(folder);
    match id {
        Some(id) => sessions.insert(harness.id().into(), Value::String(id.into())),
        None => sessions.remove(harness.id()),
    };
    let text = format!("{}\n", pretty(&json!({ "sessions": sessions })));
    write_atomically(&folder.join("state.json"), text.as_bytes(), 0o600)
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct Turn {
    workbook_id: String,
    page: Arc<dyn AgentPage>,
    run: Mutex<Option<Arc<HarnessRun>>>,
    stopped: AtomicBool,
    /// True once the turn ended
    ended: watch::Sender<bool>,
}

impl Turn {
    async fn ended(&self) {
        let _ = self.ended.subscribe().wait_for(|ended| *ended).await;
    }
}

struct PendingCall {
    turn: Arc<Turn>,
    writer: CallWriter,
}

#[derive(Default)]
struct State {
    /// The turns that run, by workbook
    turns: HashMap<String, Arc<Turn>>,
    calls: HashMap<u64, PendingCall>,
    next_call_id: u64,
    closed: bool,
}

struct Inner {
    options: AgentHostOptions,
    state: Mutex<State>,
    server: tokio::sync::Mutex<Option<Arc<AgentServer>>>,
    search_path: tokio::sync::OnceCell<String>,
    guide: tokio::sync::Mutex<Option<String>>,
    /// The writes of the conversations, one at a time per workbook; forget waits for them
    conversations: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

/// The agents of the app, see the module comment. Cloning shares the host
#[derive(Clone)]
pub struct AgentHost {
    inner: Arc<Inner>,
}

/// The calls of the server go to the host while it lives
struct Calls(Weak<Inner>);

impl CallHandler for Calls {
    fn accepts(&self, workbook_id: &str) -> bool {
        self.0.upgrade().is_some_and(|inner| lock(&inner.state).turns.contains_key(workbook_id))
    }

    fn call(&self, request: CallRequest, writer: CallWriter) {
        let Some(inner) = self.0.upgrade() else { return };
        let mut state = lock(&inner.state);
        let Some(turn) = state.turns.get(&request.workbook_id).cloned() else {
            drop(state);
            writer.write(CallPart {
                err: Some("error: DashQL runs no question on this workbook\n".into()),
                exit: Some(2),
                ..CallPart::default()
            });
            return;
        };
        state.next_call_id += 1;
        let call_id = state.next_call_id;
        state.calls.insert(call_id, PendingCall { turn: turn.clone(), writer: writer.clone() });
        drop(state);
        // The command went away, e.g. on Ctrl-C, before its call ended
        let calls = self.0.clone();
        let page = turn.page.clone();
        tokio::spawn(async move {
            if writer.aborted().await {
                let removed = calls.upgrade().is_some_and(|inner| lock(&inner.state).calls.remove(&call_id).is_some());
                if removed {
                    page.cancel_call(call_id);
                }
            }
        });
        turn.page.call(&AgentCall { call_id, request });
    }
}

/// What the harness of a turn tells, to the page and into the folder of the workbook
struct TurnSink {
    workbook_id: String,
    page: Arc<dyn AgentPage>,
    folder: PathBuf,
    harness: Harness,
    session: Arc<Mutex<Option<String>>>,
}

impl ReaderSink for TurnSink {
    fn tool(&mut self, event: AgentEvent) {
        // The page tells the `dashql` commands itself, from their calls
        let status = match &event {
            AgentEvent::PreToolUse { status, .. } | AgentEvent::PostToolUse { status, .. } => status.as_str(),
            _ => "",
        };
        if !is_plumbing_step(status) {
            self.page.event(&self.workbook_id, &event);
        }
    }

    fn say(&mut self, text: &str) {
        self.page.event(&self.workbook_id, &AgentEvent::Say { text: text.into() });
    }

    fn session(&mut self, id: &str) {
        let mut session = lock(&self.session);
        if !is_session_id(id) || session.as_deref() == Some(id) {
            return;
        }
        *session = Some(id.into());
        // Kept at once, a stopped turn leaves a conversation as well
        if let Err(error) = write_session(&self.folder, self.harness, Some(id)) {
            eprintln!("Failed to keep the session of the agent: {error}");
        }
    }
}

impl AgentHost {
    pub fn new(options: AgentHostOptions) -> AgentHost {
        AgentHost {
            inner: Arc::new(Inner {
                options,
                state: Mutex::default(),
                server: tokio::sync::Mutex::new(None),
                search_path: tokio::sync::OnceCell::new(),
                guide: tokio::sync::Mutex::new(None),
                conversations: Mutex::default(),
            }),
        }
    }

    /// The folder of a workbook
    pub fn folder_of(&self, workbook_id: &str) -> Result<PathBuf, String> {
        if !is_workbook_id(workbook_id) {
            return Err("Rejected workbook id".into());
        }
        Ok(self.inner.options.root.join("workbooks").join(workbook_id))
    }

    /// The server of the calls, started with the first question
    pub async fn server(&self) -> Result<Arc<AgentServer>, String> {
        let mut server = self.inner.server.lock().await;
        if let Some(server) = server.as_ref() {
            return Ok(server.clone());
        }
        let started = AgentServer::start(Arc::new(Calls(Arc::downgrade(&self.inner))))
            .await
            .map_err(|e| format!("The agent server did not start: {e}"))?;
        let started = Arc::new(started);
        *server = Some(started.clone());
        Ok(started)
    }

    async fn search_path(&self) -> String {
        let options = &self.inner.options;
        self.inner
            .search_path
            .get_or_init(|| async {
                match &options.search_path {
                    Some(path) => path.clone(),
                    None => resolve_login_shell_path(&options.env).await,
                }
            })
            .await
            .clone()
    }

    /// The guide of `dashql`, which fits the commands of its build
    async fn guide(&self) -> Result<String, String> {
        let mut guide = self.inner.guide.lock().await;
        if let Some(guide) = guide.as_ref() {
            return Ok(guide.clone());
        }
        let failed = |e: &dyn std::fmt::Display| format!("The dashql command of the app failed: {e}");
        let child = tokio::process::Command::new(&self.inner.options.dashql_binary)
            .arg("guide")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| failed(&e))?;
        let output = tokio::time::timeout(GUIDE_TIMEOUT, child.wait_with_output())
            .await
            .map_err(|_| failed(&"it took too long"))?
            .map_err(|e| failed(&e))?;
        if !output.status.success() {
            return Err(failed(&format!("{}, {}", output.status, String::from_utf8_lossy(&output.stderr).trim())));
        }
        if output.stdout.len() > MAX_GUIDE_BYTES {
            return Err(failed(&"its guide is too long"));
        }
        let text = String::from_utf8_lossy(&output.stdout).into_owned();
        *guide = Some(text.clone());
        Ok(text)
    }

    /// The harnesses and whether the machine has them: `{ harnesses: [{ id, available }] }`
    pub async fn info(&self) -> Value {
        let search_path = self.search_path().await;
        let harnesses: Vec<Value> = Harness::ALL
            .iter()
            .map(|harness| {
                json!({ "id": harness.id(), "available": resolve_program(harness.program(), &search_path).is_some() })
            })
            .collect();
        json!({ "harnesses": harnesses })
    }

    /// Start a turn: returns once the harness started, the page gets the events of the turn
    pub async fn ask(&self, question: AgentQuestion, page: Arc<dyn AgentPage>) -> Result<(), String> {
        let AgentQuestion { workbook_id, harness, prompt } = question;
        if !is_workbook_id(&workbook_id) {
            return Err("Rejected workbook id".into());
        }
        let harness = Harness::parse(&harness).ok_or("Unknown harness")?;
        if prompt.len() > MAX_PROMPT_BYTES {
            return Err("Rejected question".into());
        }
        // The turn holds the workbook while it starts, a second question is refused
        let turn = {
            let mut state = lock(&self.inner.state);
            if state.closed {
                return Err("DashQL is quitting".into());
            }
            if state.turns.contains_key(&workbook_id) {
                return Err("The agent still works on a question of this workbook".into());
            }
            let turn = Arc::new(Turn {
                workbook_id: workbook_id.clone(),
                page: page.clone(),
                run: Mutex::new(None),
                stopped: AtomicBool::new(false),
                ended: watch::Sender::new(false),
            });
            state.turns.insert(workbook_id.clone(), turn.clone());
            turn
        };
        let mut started = false;
        let result = self.start_turn(&turn, harness, prompt, &mut started).await;
        if let Err(message) = result {
            let stop =
                started.then(|| AgentEvent::Stop { message: None, error: Some(message.clone()), interrupted: false });
            self.end_turn(&turn, stop);
            if !started {
                return Err(message);
            }
        }
        Ok(())
    }

    async fn start_turn(
        &self,
        turn: &Arc<Turn>,
        harness: Harness,
        prompt: String,
        started: &mut bool,
    ) -> Result<(), String> {
        let options = &self.inner.options;
        let search_path = self.search_path().await;
        let program = resolve_program(harness.program(), &search_path).ok_or_else(|| {
            format!("{} is not installed: it is not on the PATH of your login shell", harness.program())
        })?;
        let (server, guide) = tokio::join!(self.server(), self.guide());
        let (server, guide) = (server?, guide?);
        let folder = self.folder_of(&turn.workbook_id)?;
        let session = {
            let (folder, workbook_id, guide) = (folder.clone(), turn.workbook_id.clone(), guide.clone());
            let (url, token, binary) = (server.url.clone(), server.token.clone(), options.dashql_binary.clone());
            blocking(move || {
                prepare_folder(&folder, &workbook_id, &url, &token, &binary, &guide).map_err(|e| e.to_string())?;
                Ok(read_sessions(&folder).get(harness.id()).and_then(Value::as_str).map(str::to_string))
            })
            .await?
        };
        if turn.stopped.load(Ordering::SeqCst) {
            return Err("The question was stopped".into());
        }
        // The page opened the turn when it asked, the events of the harness follow
        *started = true;
        let mut env = options.env.clone();
        let bin = folder.join("bin").display().to_string();
        let path = [bin.as_str(), search_path.as_str()].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>();
        env.insert("PATH".into(), path.join(":"));
        let new_session = Arc::new(Mutex::new(None));
        let sink = TurnSink {
            workbook_id: turn.workbook_id.clone(),
            page: turn.page.clone(),
            folder: folder.clone(),
            harness,
            session: new_session.clone(),
        };
        let run = Arc::new(spawn_harness(HarnessSpawn {
            harness,
            program,
            args: harness_args(harness, &prompt, session.as_deref(), &guide),
            cwd: folder.clone(),
            env,
            sink: Box::new(sink),
            kill_grace: options.kill_grace,
        }));
        *lock(&turn.run) = Some(run.clone());
        // A stop while the harness started
        if turn.stopped.load(Ordering::SeqCst) {
            run.stop();
        }
        let (host, turn) = (self.clone(), turn.clone());
        tokio::spawn(async move {
            let outcome = run.done().await;
            // A session that could not be resumed is gone, the next question starts a new one
            if outcome.error.is_some() && !outcome.stopped && session.is_some() && lock(&new_session).is_none() {
                let _ = blocking(move || write_session(&folder, harness, None).map_err(|e| e.to_string())).await;
            }
            let message = Some(outcome.message).filter(|message| !message.is_empty());
            let stop = if outcome.stopped || turn.stopped.load(Ordering::SeqCst) {
                AgentEvent::Stop { message, error: None, interrupted: true }
            } else {
                AgentEvent::Stop { message, error: outcome.error, interrupted: false }
            };
            host.end_turn(&turn, Some(stop));
        });
        Ok(())
    }

    fn end_turn(&self, turn: &Arc<Turn>, stop: Option<AgentEvent>) {
        let calls: Vec<(u64, PendingCall)> = {
            let mut state = lock(&self.inner.state);
            if state.turns.get(&turn.workbook_id).is_some_and(|current| Arc::ptr_eq(current, turn)) {
                state.turns.remove(&turn.workbook_id);
            }
            let ids: Vec<u64> =
                state.calls.iter().filter(|(_, call)| Arc::ptr_eq(&call.turn, turn)).map(|(id, _)| *id).collect();
            ids.into_iter().filter_map(|id| state.calls.remove(&id).map(|call| (id, call))).collect()
        };
        for (call_id, call) in calls {
            call.writer.write(CallPart {
                err: Some("error: the question ended\n".into()),
                exit: Some(1),
                ..CallPart::default()
            });
            turn.page.cancel_call(call_id);
        }
        if let Some(stop) = stop {
            turn.page.event(&turn.workbook_id, &stop);
        }
        turn.ended.send_replace(true);
    }

    /// Stop the turn of a workbook, returns once it ended
    pub async fn stop(&self, workbook_id: &str) {
        let Some(turn) = lock(&self.inner.state).turns.get(workbook_id).cloned() else { return };
        turn.stopped.store(true, Ordering::SeqCst);
        let run = lock(&turn.run).clone();
        if let Some(run) = run {
            run.stop();
        }
        turn.ended().await;
    }

    fn conversation_lock(&self, workbook_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        lock(&self.inner.conversations).entry(workbook_id.to_string()).or_default().clone()
    }

    /// Stop the turn of a workbook and forget its conversations: the one that the page shows and the sessions of the
    /// harnesses, the next question starts a new conversation
    pub async fn forget(&self, workbook_id: &str) -> Result<(), String> {
        let folder = self.folder_of(workbook_id)?;
        self.stop(workbook_id).await;
        let conversation = self.conversation_lock(workbook_id);
        let _writes = conversation.lock().await;
        blocking(move || remove_folder(&folder).map_err(|e| e.to_string())).await
    }

    /// The conversation of a workbook as the page kept it, null without one. The page reads what it wrote
    pub async fn read_conversation(&self, workbook_id: &str) -> Result<Value, String> {
        let file = self.folder_of(workbook_id)?.join(CONVERSATION_FILE);
        blocking(move || {
            let text = std::fs::read_to_string(file).ok();
            Ok(text.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null))
        })
        .await
    }

    /// Keep the conversation of a workbook as the page shows it, plain JSON that the page reads again
    pub async fn write_conversation(&self, workbook_id: &str, conversation: &Value) -> Result<(), String> {
        let folder = self.folder_of(workbook_id)?;
        let text = conversation.to_string();
        if !(conversation.is_object() || conversation.is_array()) || text.len() > MAX_CONVERSATION_BYTES {
            return Err("Rejected conversation".into());
        }
        let lock = self.conversation_lock(workbook_id);
        let _write = lock.lock().await;
        blocking(move || {
            std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
            std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
            write_atomically(&folder.join(CONVERSATION_FILE), format!("{text}\n").as_bytes(), 0o600)
                .map_err(|e| e.to_string())
        })
        .await
    }

    /// Stop the turns of a page that went away
    pub async fn detach(&self, page: &Arc<dyn AgentPage>) {
        let workbooks: Vec<String> = lock(&self.inner.state)
            .turns
            .values()
            .filter(|turn| same_page(&turn.page, page))
            .map(|turn| turn.workbook_id.clone())
            .collect();
        for workbook_id in workbooks {
            self.stop(&workbook_id).await;
        }
    }

    /// An answer of the page to a call of its agent: `{ callId, out?, err?, exit? }`
    pub fn reply(&self, page: &Arc<dyn AgentPage>, reply: &Value) {
        let Some(call_id) = reply.get("callId").and_then(Value::as_u64) else { return };
        // A number that is no exit code ends the call with 1
        let exit = reply.get("exit").filter(|exit| exit.is_number()).map(|exit| exit.as_i64().unwrap_or(-1));
        let writer = {
            let mut state = lock(&self.inner.state);
            let Some(call) = state.calls.get(&call_id) else { return };
            if !same_page(&call.turn.page, page) {
                return;
            }
            let writer = call.writer.clone();
            if exit.is_some() {
                state.calls.remove(&call_id);
            }
            writer
        };
        let text = |key: &str| reply.get(key).and_then(Value::as_str).map(str::to_string);
        writer.write(CallPart { out: text("out"), err: text("err"), exit });
    }

    /// Write a file of a call into the folder of a workbook whose question runs, returns its path in the folder
    pub fn write_file(
        &self,
        page: &Arc<dyn AgentPage>,
        workbook_id: &str,
        kind: &str,
        name: &str,
        data: &[u8],
    ) -> Result<String, String> {
        let runs = lock(&self.inner.state).turns.get(workbook_id).is_some_and(|turn| same_page(&turn.page, page));
        if !runs {
            return Err("No question runs on this workbook".into());
        }
        let kind = FileKind::parse(kind).ok_or("Rejected file kind")?;
        if !is_file_name(name) {
            return Err("Rejected file name".into());
        }
        let relative = format!("{}/{name}", kind.folder());
        std::fs::write(self.folder_of(workbook_id)?.join(&relative), data).map_err(|e| e.to_string())?;
        Ok(relative)
    }

    /// Stop every turn and the server, when the app quits
    pub async fn close(&self) {
        let workbooks: Vec<String> = {
            let mut state = lock(&self.inner.state);
            state.closed = true;
            state.turns.keys().cloned().collect()
        };
        for workbook_id in workbooks {
            self.stop(&workbook_id).await;
        }
        if let Some(server) = self.inner.server.lock().await.take() {
            server.close();
        }
    }
}

/// The folder of a workbook for a turn: the session of the server, the `dashql` command and the instructions
fn prepare_folder(
    folder: &Path,
    workbook_id: &str,
    url: &str,
    token: &str,
    dashql: &Path,
    guide: &str,
) -> std::io::Result<()> {
    std::fs::create_dir_all(folder)?;
    std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))?;
    for dir in ["bin", "charts", "results"] {
        std::fs::create_dir_all(folder.join(dir))?;
    }
    // No file of an earlier question passes an older script text
    remove_folder(&folder.join(INPUT_FOLDER))?;
    std::fs::create_dir(folder.join(INPUT_FOLDER))?;
    let session_file = folder.join("session.json");
    let session = pretty(&json!({ "url": url, "token": token, "workbookId": workbook_id }));
    write_with_mode(&session_file, format!("{session}\n").as_bytes(), 0o600)?;
    // The session is an argument of every command, nothing comes from the environment
    let command = format!(
        "#!/bin/sh\nexec {} --session {} \"$@\"\n",
        shell_word(&dashql.display().to_string()),
        shell_word(&session_file.display().to_string())
    );
    write_with_mode(&folder.join("bin").join("dashql"), command.as_bytes(), 0o755)?;
    // The guide of dashql holds the instructions
    std::fs::write(folder.join("AGENTS.md"), guide)?;
    // Claude Code has the guide in its system prompt
    std::fs::write(
        folder.join("CLAUDE.md"),
        "The guide of DashQL is in your system prompt. Work only through the `dashql` commands.\n",
    )?;
    std::fs::write(folder.join("opencode.json"), OPENCODE_CONFIG)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_names() {
        assert!(is_workbook_id("0f8c2a1e-3b4d-4c5e-9f60-718293a4b5c6"));
        assert!(is_workbook_id(&"a".repeat(128)));
        assert!(!is_workbook_id(&"a".repeat(129)));
        assert!(!is_workbook_id("../x"));
        assert!(!is_workbook_id("-x"));
        assert!(!is_workbook_id(""));
        assert!(is_file_name("_orders.v1@2x.png"));
        assert!(!is_file_name("../x.png"));
        assert!(!is_file_name("a..b"));
        assert!(!is_file_name(".hidden"));
        assert!(!is_file_name("a/b"));
        assert!(is_session_id("ses_1:a.b-c"));
        assert!(!is_session_id("--resume"));
        assert!(!is_session_id("a b"));
    }

    #[test]
    fn shell_words_and_json() {
        assert_eq!(shell_word("/a b/it's"), "'/a b/it'\\''s'");
        assert_eq!(pretty(&json!({ "a": 1 })), "{\n    \"a\": 1\n}");
    }

    #[test]
    fn the_call_of_the_page() {
        let request =
            CallRequest { workbook_id: "w1".into(), command: "scripts".into(), args: Map::new(), input: None };
        assert_eq!(
            AgentCall { call_id: 1, request }.to_json(),
            json!({ "callId": 1, "workbookId": "w1", "command": "scripts", "args": {}, "input": null })
        );
    }
}
