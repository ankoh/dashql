//! The agents without the app (agent/): the server of the calls, the runs of the harnesses and the host, with a fake
//! Claude Code and the real `dashql` command (//packages/dashql-cli:dashql), as agent_*.test.ts of Electron.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use agent_host::harness::{resolve_login_shell_path, resolve_program, spawn_harness, HarnessSpawn, RunOutcome};
use agent_host::readers::ReaderSink;
use agent_host::server::{AgentServer, CallHandler, CallPart, CallRequest, CallWriter, MAX_CALL_BYTES};
use agent_host::{AgentCall, AgentEvent, AgentHost, AgentHostOptions, AgentPage, AgentQuestion, Harness};
use serde_json::{json, Value};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

fn temp_dir() -> PathBuf {
    let base = std::env::var("TEST_TMPDIR").map(PathBuf::from).unwrap_or_else(|_| std::env::temp_dir());
    let dir = base.join(format!("dashql-agent-{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    // The folders of macOS are behind /private, the harness reports the resolved one
    dir.canonicalize().unwrap()
}

/// An executable script. A child writes it: a file that this process held open for writing would be open in the
/// children that other test threads fork until they exec, and an exec of the script would fail with ETXTBSY
fn script(dir: &Path, name: &str, text: &str) -> PathBuf {
    let file = dir.join(name);
    let mut writer = std::process::Command::new("/bin/sh")
        .args(["-c", "cat > \"$0\" && chmod 755 \"$0\""])
        .arg(&file)
        .stdin(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    writer.stdin.take().unwrap().write_all(text.as_bytes()).unwrap();
    assert!(writer.wait().unwrap().success(), "cannot write {}", file.display());
    file
}

fn dashql() -> PathBuf {
    let runfiles = std::env::current_dir().unwrap();
    runfiles.join(std::env::var("DASHQL_CLI").expect("DASHQL_CLI is the rootpath of the dashql command"))
}

fn mode(path: &Path) -> u32 {
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}

// The server

/// An answer: its status and body. The requests are HTTP/1.0 as the ones of `dashql`
async fn post(url: &str, token: &str, path: &str, body: &str) -> (u16, String) {
    let address = url.trim_start_matches("http://").to_string();
    let request = format!(
        "POST {path} HTTP/1.0\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    tokio::task::spawn_blocking(move || {
        let mut stream = std::net::TcpStream::connect(address).unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut answer = Vec::new();
        let _ = stream.read_to_end(&mut answer);
        let answer = String::from_utf8_lossy(&answer).into_owned();
        let (head, body) = answer.split_once("\r\n\r\n").unwrap_or((&answer, ""));
        let status = head.split(' ').nth(1).and_then(|status| status.parse().ok()).unwrap_or(0);
        (status, body.to_string())
    })
    .await
    .unwrap()
}

/// Answers every call of the workbook w1 with its command, and holds the call of `wait`
#[derive(Default)]
struct TestHandler {
    calls: Mutex<Vec<CallRequest>>,
    aborted: tokio::sync::watch::Sender<Vec<String>>,
    this: Mutex<Weak<TestHandler>>,
}

impl CallHandler for TestHandler {
    fn accepts(&self, workbook_id: &str) -> bool {
        workbook_id == "w1"
    }

    fn call(&self, call: CallRequest, writer: CallWriter) {
        self.calls.lock().unwrap().push(call.clone());
        if call.command == "wait" {
            let this = self.this.lock().unwrap().clone();
            tokio::spawn(async move {
                if writer.aborted().await {
                    this.upgrade().unwrap().aborted.send_modify(|aborted| aborted.push(call.command));
                }
            });
            return;
        }
        writer.write(CallPart {
            out: Some(format!("{} {}\n", call.command, Value::Object(call.args))),
            ..Default::default()
        });
        writer.write(CallPart { err: Some("a warning\n".into()), ..Default::default() });
        writer.write(CallPart { exit: Some(if call.command == "fail" { 1 } else { 0 }), ..Default::default() });
    }
}

async fn test_server() -> (Arc<TestHandler>, AgentServer) {
    let handler = Arc::new(TestHandler::default());
    *handler.this.lock().unwrap() = Arc::downgrade(&handler);
    let server = AgentServer::start(handler.clone()).await.unwrap();
    (handler, server)
}

#[tokio::test]
async fn the_server_answers_a_call_with_the_lines_of_the_page() {
    let (handler, server) = test_server().await;
    assert!(server.url.starts_with("http://127.0.0.1:"));
    assert_eq!(server.token.len(), 64);
    let body =
        json!({ "workbookId": "w1", "command": "script edit", "args": { "script": "orders" }, "input": "select 1" });
    let (status, text) = post(&server.url, &server.token, "/v1/call", &body.to_string()).await;
    assert_eq!(status, 200);
    let lines: Vec<Value> = text.trim().split('\n').map(|line| serde_json::from_str(line).unwrap()).collect();
    assert_eq!(
        lines,
        vec![
            json!({ "out": "script edit {\"script\":\"orders\"}\n" }),
            json!({ "err": "a warning\n" }),
            json!({ "exit": 0 })
        ]
    );
    assert_eq!(handler.calls.lock().unwrap().first().map(|call| call.input.clone()), Some(Some("select 1".into())));
    let (_, failed) = post(&server.url, &server.token, "/v1/call", r#"{"workbookId":"w1","command":"fail"}"#).await;
    assert!(failed.contains("{\"exit\":1}"), "{failed}");
}

#[tokio::test]
async fn the_server_refuses_what_is_no_call_of_a_question() {
    let (_, server) = test_server().await;
    let call = r#"{"workbookId":"w1","command":"scripts"}"#;
    assert_eq!(post(&server.url, "wrong", "/v1/call", call).await.0, 401);
    assert_eq!(post(&server.url, &server.token, "/v1/state", call).await.0, 404);
    assert_eq!(post(&server.url, &server.token, "/v1/call", "not json").await.0, 400);
    assert_eq!(
        post(&server.url, &server.token, "/v1/call", r#"{"workbookId":"w1","command":"Bad Command"}"#).await.0,
        400
    );
    assert_eq!(
        post(&server.url, &server.token, "/v1/call", r#"{"workbookId":"w1","command":"script edit","input":3}"#)
            .await
            .0,
        400
    );
    assert_eq!(
        post(&server.url, &server.token, "/v1/call", r#"{"workbookId":"w2","command":"scripts"}"#).await,
        (409, "DashQL runs no question on this workbook".into())
    );
    let large =
        json!({ "workbookId": "w1", "command": "script edit", "input": "x".repeat(MAX_CALL_BYTES + 1) }).to_string();
    assert_eq!(post(&server.url, &server.token, "/v1/call", &large).await.0, 413);
    // A refused call gets its answer once its body was read, not a reset
    assert_eq!(post(&server.url, "wrong", "/v1/call", &large).await.0, 401);
}

#[tokio::test]
async fn the_server_runs_one_call_at_a_time_and_aborts_a_call_whose_command_went_away() {
    let (handler, server) = test_server().await;
    let address = server.url.trim_start_matches("http://").to_string();
    let body = r#"{"workbookId":"w1","command":"wait"}"#;
    let request = format!(
        "POST /v1/call HTTP/1.0\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n\r\n{body}",
        server.token,
        body.len()
    );
    let mut waiting = tokio::task::spawn_blocking(move || {
        let mut stream = std::net::TcpStream::connect(address).unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut head = [0u8; 12];
        stream.read_exact(&mut head).unwrap();
        assert_eq!(&head, b"HTTP/1.0 200");
        stream
    })
    .await
    .unwrap();
    let (status, text) =
        post(&server.url, &server.token, "/v1/call", r#"{"workbookId":"w1","command":"scripts"}"#).await;
    assert_eq!(status, 409);
    assert!(text.contains("one at a time"), "{text}");
    let _ = waiting.flush();
    drop(waiting);
    let mut aborted = handler.aborted.subscribe();
    let aborted = tokio::time::timeout(Duration::from_secs(30), aborted.wait_for(|aborted| !aborted.is_empty()))
        .await
        .expect("the call was not aborted")
        .unwrap()
        .clone();
    assert_eq!(aborted, vec!["wait".to_string()]);
    assert_eq!(post(&server.url, &server.token, "/v1/call", r#"{"workbookId":"w1","command":"scripts"}"#).await.0, 200);
}

// The harnesses

#[test]
fn programs_resolve_on_a_path_to_executable_files() {
    let dir = temp_dir();
    let claude = script(&dir, "claude", "#!/bin/sh\n");
    std::fs::write(dir.join("codex"), "not executable").unwrap();
    let search_path = format!("/nonexistent:{}", dir.display());
    assert_eq!(resolve_program("claude", &search_path), Some(claude.clone()));
    assert_eq!(resolve_program("codex", &search_path), None);
    assert_eq!(resolve_program("opencode", &search_path), None);
    assert_eq!(resolve_program(&claude.display().to_string(), ""), Some(claude));
}

#[tokio::test]
async fn the_path_comes_from_the_login_shell_between_its_markers() {
    let dir = temp_dir();
    let shell = script(
        &dir,
        "shell",
        "#!/bin/sh\necho 'Welcome!'\nprintf '__DASHQL_PATH__/opt/homebrew/bin:/usr/bin__DASHQL_PATH__'\n",
    );
    let env = |shell: Option<&Path>, path: &str| {
        let mut env = HashMap::from([("PATH".to_string(), path.to_string())]);
        if let Some(shell) = shell {
            env.insert("SHELL".into(), shell.display().to_string());
        }
        env
    };
    assert_eq!(resolve_login_shell_path(&env(Some(&shell), "/usr/bin")).await, "/opt/homebrew/bin:/usr/bin");
    let failing = script(&dir, "failing", "#!/bin/sh\nexit 1\n");
    assert_eq!(resolve_login_shell_path(&env(Some(&failing), "/usr/bin")).await, "/usr/bin");
    assert_eq!(resolve_login_shell_path(&env(None, "/bin")).await, "/bin");
}

/// Records what a run tells
#[derive(Clone, Default)]
struct Recorded {
    tools: Arc<Mutex<Vec<AgentEvent>>>,
    sessions: Arc<Mutex<Vec<String>>>,
}

impl ReaderSink for Recorded {
    fn tool(&mut self, event: AgentEvent) {
        self.tools.lock().unwrap().push(event);
    }
    fn say(&mut self, _text: &str) {}
    fn session(&mut self, id: &str) {
        self.sessions.lock().unwrap().push(id.into());
    }
}

fn run(harness: Harness, program: PathBuf, dir: &Path, sink: Recorded) -> agent_host::harness::HarnessRun {
    spawn_harness(HarnessSpawn {
        harness,
        program,
        args: Vec::new(),
        cwd: dir.to_path_buf(),
        env: HashMap::from([("PATH".to_string(), "/usr/bin:/bin".to_string())]),
        sink: Box::new(sink),
        kill_grace: Duration::from_millis(200),
    })
}

#[tokio::test]
async fn a_run_reads_the_lines_of_the_harness_and_ends_with_its_outcome() {
    let dir = temp_dir();
    let lines = [
        json!({ "type": "system", "subtype": "init", "session_id": "c-1" }),
        json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "dashql scripts" } }] } }),
        json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": "ok" }] } }),
        json!({ "type": "result", "subtype": "success", "result": "Done" }),
    ];
    let words: Vec<String> = lines.iter().map(|line| format!("'{line}'")).collect();
    let program = script(&dir, "claude", &format!("#!/bin/sh\npwd > cwd.txt\nprintf '%s\\n' {}\n", words.join(" ")));
    let recorded = Recorded::default();
    let outcome = run(Harness::Claude, program, &dir, recorded.clone()).done().await;
    assert_eq!(outcome, RunOutcome { message: "Done".into(), error: None, stopped: false });
    assert_eq!(*recorded.sessions.lock().unwrap(), vec!["c-1".to_string()]);
    let kinds: Vec<&str> = recorded
        .tools
        .lock()
        .unwrap()
        .iter()
        .map(|event| match event {
            AgentEvent::PreToolUse { .. } => "PreToolUse",
            AgentEvent::PostToolUse { .. } => "PostToolUse",
            _ => "other",
        })
        .collect();
    assert_eq!(kinds, vec!["PreToolUse", "PostToolUse"]);
    assert_eq!(std::fs::read_to_string(dir.join("cwd.txt")).unwrap().trim(), dir.display().to_string());
}

#[tokio::test]
async fn a_run_keeps_a_character_that_the_output_splits() {
    let dir = temp_dir();
    // The two bytes of ü, written apart
    let program = script(
        &dir,
        "claude",
        "#!/bin/sh\nprintf '{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"Gr\\303'\nsleep 0.2\nprintf '\\274n\"}\\n'\n",
    );
    let outcome = run(Harness::Claude, program, &dir, Recorded::default()).done().await;
    assert_eq!(outcome, RunOutcome { message: "Grün".into(), error: None, stopped: false });
}

#[tokio::test]
async fn a_run_tells_a_harness_that_failed_with_the_end_of_its_stderr() {
    let dir = temp_dir();
    let program = script(&dir, "codex", "#!/bin/sh\necho 'error: unexpected argument' >&2\nexit 2\n");
    let outcome = run(Harness::Codex, program, &dir, Recorded::default()).done().await;
    assert_eq!(outcome.error.as_deref(), Some("The harness exited with code 2: error: unexpected argument"));
}

#[tokio::test]
async fn a_run_tells_a_program_that_does_not_start() {
    let dir = temp_dir();
    let outcome = run(Harness::Codex, dir.join("missing"), &dir, Recorded::default()).done().await;
    let error = outcome.error.unwrap();
    assert!(error.starts_with("Cannot start ") && error.contains("missing"), "{error}");
}

#[tokio::test]
async fn stop_kills_the_process_group_with_the_commands_of_the_agent() {
    let dir = temp_dir();
    // The harness and a command of its agent ignore SIGTERM, the kill after the grace ends them
    let program = script(
        &dir,
        "opencode",
        "#!/bin/sh\ntrap '' TERM\nsh -c 'trap \"\" TERM; echo $$ > child.pid; while true; do sleep 1; done' &\nwhile true; do sleep 1; done\n",
    );
    let harness = run(Harness::Opencode, program, &dir, Recorded::default());
    let pid_file = dir.join("child.pid");
    let deadline = Instant::now() + Duration::from_secs(30);
    let child = loop {
        match std::fs::read_to_string(&pid_file) {
            Ok(pid) if pid.ends_with('\n') => break pid.trim().to_string(),
            _ => assert!(Instant::now() < deadline, "the command of the agent didn't start"),
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert!(runs(&child));
    harness.stop();
    assert!(harness.done().await.stopped);
    // The killed command is an orphan, a zombie until whoever adopted it reaps it
    let deadline = Instant::now() + Duration::from_secs(30);
    while runs(&child) {
        assert!(Instant::now() < deadline, "the command of the agent still runs");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Whether the process runs: it exists and is no zombie
fn runs(pid: &str) -> bool {
    let state = std::process::Command::new("/bin/ps").args(["-o", "stat=", "-p", pid]).output().unwrap();
    let state = String::from_utf8_lossy(&state.stdout);
    !state.trim().is_empty() && !state.trim().starts_with('Z')
}

// The host

/// A Claude Code that calls `dashql scripts` and answers with its output, or sleeps for `sleep`
const FAKE_CLAUDE: &str = r#"#!/bin/sh
printf '%s\n' "$@" > "$PWD/args.txt"
case "$*" in *sleep*) trap '' TERM; while true; do sleep 1; done;; esac
echo '{"type":"system","subtype":"init","session_id":"c-1"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"I list the scripts."},{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"dashql scripts"}},{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"ls"}}]}}'
OUT=$(dashql scripts 2>&1)
echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"},{"type":"tool_result","tool_use_id":"t2","content":"ok"}]}}'
printf '{"type":"result","subtype":"success","result":"scripts: %s"}\n' "$OUT"
"#;

/// A page that records the events and answers every call with the names of the scripts
#[derive(Default)]
struct FakePage {
    events: Mutex<Vec<Value>>,
    calls: Mutex<Vec<Value>>,
    host: Mutex<Option<AgentHost>>,
    this: Mutex<Weak<FakePage>>,
    stops: tokio::sync::watch::Sender<usize>,
}

impl FakePage {
    fn new(host: Option<AgentHost>) -> Arc<FakePage> {
        let page = Arc::new(FakePage::default());
        *page.this.lock().unwrap() = Arc::downgrade(&page);
        *page.host.lock().unwrap() = host;
        page
    }

    /// Wait until the page got more than `before` Stop events
    async fn stopped(&self, before: usize) {
        let mut stops = self.stops.subscribe();
        tokio::time::timeout(Duration::from_secs(30), stops.wait_for(|stops| *stops > before)).await.unwrap().unwrap();
    }

    fn events(&self) -> Vec<Value> {
        self.events.lock().unwrap().clone()
    }
}

impl AgentPage for FakePage {
    fn event(&self, _workbook_id: &str, event: &AgentEvent) {
        self.events.lock().unwrap().push(event.to_json());
        if matches!(event, AgentEvent::Stop { .. }) {
            self.stops.send_modify(|stops| *stops += 1);
        }
    }

    fn call(&self, call: &AgentCall) {
        self.calls.lock().unwrap().push(call.to_json());
        let host = self.host.lock().unwrap().clone().unwrap();
        let page: Arc<dyn AgentPage> = self.this.lock().unwrap().upgrade().unwrap();
        host.reply(&page, &json!({ "callId": call.call_id, "out": "orders.sql" }));
        host.reply(&page, &json!({ "callId": call.call_id, "exit": 0 }));
    }

    fn cancel_call(&self, _call_id: u64) {}
}

struct Setup {
    root: PathBuf,
    host: AgentHost,
    page: Arc<FakePage>,
}

impl Setup {
    fn page(&self) -> Arc<dyn AgentPage> {
        self.page.clone()
    }

    fn question(&self, workbook_id: &str, harness: &str, prompt: &str) -> AgentQuestion {
        AgentQuestion { workbook_id: workbook_id.into(), harness: harness.into(), prompt: prompt.into() }
    }
}

fn setup() -> Setup {
    setup_searching("/usr/bin:/bin")
}

/// A host that searches the harnesses in a folder with the fake Claude Code, then in `system_path`
fn setup_searching(system_path: &str) -> Setup {
    let dir = temp_dir();
    let bin = dir.join("harnesses");
    std::fs::create_dir(&bin).unwrap();
    script(&bin, "claude", FAKE_CLAUDE);
    let root = dir.join("agent");
    let host = AgentHost::new(AgentHostOptions {
        root: root.clone(),
        dashql_binary: dashql(),
        env: HashMap::from([
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            ("HOME".to_string(), dir.display().to_string()),
        ]),
        search_path: Some(format!("{}:{system_path}", bin.display())),
        kill_grace: Duration::from_millis(200),
    });
    let page = FakePage::new(Some(host.clone()));
    Setup { root, host, page }
}

#[tokio::test]
async fn the_host_tells_which_harnesses_the_machine_has() {
    // Not on the PATH of the machine, which may have the other harnesses
    let setup = setup_searching("");
    assert_eq!(
        setup.host.info().await,
        json!({ "harnesses": [
            { "id": "claude", "available": true },
            { "id": "codex", "available": false },
            { "id": "opencode", "available": false },
        ] })
    );
}

#[tokio::test]
async fn a_question_runs_in_the_folder_of_the_workbook_its_agent_calls_the_page_the_next_resumes() {
    let setup = setup();
    let (host, page) = (&setup.host, setup.page());
    host.ask(setup.question("w1", "claude", "the prompt"), page.clone()).await.unwrap();
    setup.page.stopped(0).await;
    assert_eq!(
        setup.page.events(),
        vec![
            // The page tells the dashql commands from their calls
            json!({ "event": "Say", "text": "I list the scripts." }),
            json!({ "event": "PreToolUse", "status": "ls", "toolUseId": "t2" }),
            json!({ "event": "PostToolUse", "status": "ls", "toolUseId": "t2" }),
            json!({ "event": "Stop", "message": "scripts: orders.sql", "error": null }),
        ]
    );
    let calls = setup.page.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls.first().map(|call| (call["callId"].clone(), call["workbookId"].clone(), call["command"].clone())),
        Some((json!(1), json!("w1"), json!("scripts")))
    );

    let folder = setup.root.join("workbooks").join("w1");
    let session: Value = serde_json::from_str(&std::fs::read_to_string(folder.join("session.json")).unwrap()).unwrap();
    assert!(session["url"].as_str().unwrap().starts_with("http://127.0.0.1:"));
    assert_eq!(session["token"].as_str().unwrap().len(), 64);
    assert_eq!(session["workbookId"], "w1");
    assert_eq!(mode(&folder.join("session.json")), 0o600);
    assert_eq!(mode(&folder), 0o700);
    let command = std::fs::read_to_string(folder.join("bin").join("dashql")).unwrap();
    assert!(command.contains(&format!("--session '{}' \"$@\"", folder.join("session.json").display())), "{command}");
    let guide = std::fs::read_to_string(folder.join("AGENTS.md")).unwrap();
    assert!(guide.contains("dashql"), "{guide}");
    assert!(std::fs::read_to_string(folder.join("CLAUDE.md")).unwrap().contains("system prompt"));
    let opencode: Value =
        serde_json::from_str(&std::fs::read_to_string(folder.join("opencode.json")).unwrap()).unwrap();
    assert_eq!(opencode["permission"]["bash"], json!({ "*": "deny", "dashql *": "allow" }));
    let state: Value = serde_json::from_str(&std::fs::read_to_string(folder.join("state.json")).unwrap()).unwrap();
    assert_eq!(state, json!({ "sessions": { "claude": "c-1" } }));
    let args = std::fs::read_to_string(folder.join("args.txt")).unwrap();
    assert!(!args.split('\n').any(|arg| arg == "--resume"));
    // Claude Code has the guide in its system prompt
    assert!(args.contains(&format!("--append-system-prompt\n{}", guide.lines().next().unwrap())));

    // A file of an earlier question is gone, the next question resumes the session of the harness
    std::fs::write(folder.join("input").join("old.sql"), "select 0").unwrap();
    host.ask(setup.question("w1", "claude", "and per day?"), page).await.unwrap();
    setup.page.stopped(1).await;
    assert_eq!(std::fs::read_dir(folder.join("input")).unwrap().count(), 0);
    let resumed = std::fs::read_to_string(folder.join("args.txt")).unwrap();
    let resumed: Vec<&str> = resumed.split('\n').collect();
    let at = resumed.iter().position(|arg| *arg == "--resume").unwrap();
    assert_eq!(resumed.get(at..at + 4), Some(&["--resume", "c-1", "--", "and per day?"][..]));
}

#[tokio::test]
async fn one_question_at_a_time_per_workbook_and_a_question_stops() {
    let setup = setup();
    let (host, page) = (&setup.host, setup.page());
    host.ask(setup.question("w1", "claude", "sleep"), page.clone()).await.unwrap();
    let second = host.ask(setup.question("w1", "claude", "x"), page).await;
    assert!(second.unwrap_err().contains("still works"));
    host.stop("w1").await;
    setup.page.stopped(0).await;
    assert_eq!(
        setup.page.events().last(),
        Some(&json!({ "event": "Stop", "message": null, "error": null, "interrupted": true }))
    );
}

#[tokio::test]
async fn a_page_that_went_away_stops_its_questions() {
    let setup = setup();
    let (host, page) = (&setup.host, setup.page());
    host.ask(setup.question("w1", "claude", "sleep"), page.clone()).await.unwrap();
    host.detach(&page).await;
    setup.page.stopped(0).await;
    assert_eq!(
        setup.page.events().last(),
        Some(&json!({ "event": "Stop", "message": null, "error": null, "interrupted": true }))
    );
}

#[tokio::test]
async fn the_host_refuses_unknown_workbooks_and_harnesses_and_harnesses_that_the_machine_lacks() {
    let setup = setup_searching("");
    let (host, page) = (&setup.host, setup.page());
    assert!(host.ask(setup.question("../x", "claude", "x"), page.clone()).await.unwrap_err().contains("workbook id"));
    assert!(host.ask(setup.question("w1", "sh", "x"), page.clone()).await.unwrap_err().contains("Unknown harness"));
    assert!(host
        .ask(setup.question("w1", "codex", "x"), page.clone())
        .await
        .unwrap_err()
        .contains("codex is not installed"));
    assert!(setup.page.events().is_empty());
    // A refused question holds no workbook
    assert!(host.write_file(&page, "w1", "chart", "x.png", &[]).unwrap_err().contains("No question runs"));
}

#[tokio::test]
async fn the_files_of_a_question_go_into_its_folder_and_a_workbook_is_forgotten() {
    let setup = setup();
    let (host, page) = (&setup.host, setup.page());
    let data = [1u8, 2, 3];
    assert!(host.write_file(&page, "w1", "chart", "orders.png", &data).unwrap_err().contains("No question runs"));
    host.ask(setup.question("w1", "claude", "sleep"), page.clone()).await.unwrap();
    assert_eq!(host.write_file(&page, "w1", "chart", "orders.png", &data), Ok("charts/orders.png".into()));
    let folder = setup.root.join("workbooks").join("w1");
    assert_eq!(std::fs::read(folder.join("charts").join("orders.png")).unwrap(), data);
    assert!(host.write_file(&page, "w1", "chart", "../x.png", &data).unwrap_err().contains("file name"));
    assert!(host.write_file(&page, "w1", "script", "x.sql", &data).unwrap_err().contains("file kind"));
    // Another page may not write
    let other: Arc<dyn AgentPage> = FakePage::new(None);
    assert!(host.write_file(&other, "w1", "chart", "x.png", &data).unwrap_err().contains("No question runs"));
    host.forget("w1").await.unwrap();
    setup.page.stopped(0).await;
    assert!(!folder.exists());
}

#[tokio::test]
async fn the_host_keeps_the_conversation_of_the_page_and_forgets_it_with_the_sessions() {
    let setup = setup();
    let (host, page) = (&setup.host, setup.page());
    assert_eq!(host.read_conversation("w1").await, Ok(Value::Null));
    let one = json!({ "harness": "claude", "turns": [{ "turnId": 1 }] });
    let two = json!({ "harness": "claude", "turns": [{ "turnId": 1 }, { "turnId": 2 }] });
    // One write after the other, the last one stays
    let (first, second) = tokio::join!(host.write_conversation("w1", &one), host.write_conversation("w1", &two));
    first.unwrap();
    second.unwrap();
    assert_eq!(
        host.read_conversation("w1").await,
        Ok(json!({ "harness": "claude", "turns": [{ "turnId": 1 }, { "turnId": 2 }] }))
    );
    let folder = setup.root.join("workbooks").join("w1");
    assert_eq!(mode(&folder.join("conversation.json")), 0o600);
    assert!(host.write_conversation("w1", &json!("text")).await.unwrap_err().contains("Rejected conversation"));
    assert!(host.write_conversation("../w1", &json!({ "turns": [] })).await.unwrap_err().contains("workbook id"));
    let large = json!({ "turns": ["x".repeat(5 * 1024 * 1024)] });
    assert!(host.write_conversation("w1", &large).await.unwrap_err().contains("Rejected conversation"));
    host.ask(setup.question("w1", "claude", "the prompt"), page).await.unwrap();
    setup.page.stopped(0).await;
    assert!(folder.join("state.json").exists());
    host.forget("w1").await.unwrap();
    assert_eq!(host.read_conversation("w1").await, Ok(Value::Null));
    assert!(!folder.exists());
}

#[tokio::test]
async fn a_closed_host_takes_no_questions() {
    let setup = setup();
    let (host, page) = (&setup.host, setup.page());
    host.ask(setup.question("w1", "claude", "sleep"), page.clone()).await.unwrap();
    host.close().await;
    setup.page.stopped(0).await;
    assert!(host.ask(setup.question("w2", "claude", "x"), page).await.unwrap_err().contains("quitting"));
}
