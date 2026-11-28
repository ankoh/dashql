//! The agents in the real app (src/agent.rs): the page asks through its bridge, a harness runs, the `dashql` command
//! of its agent calls the page over the Channel, the agent provider of the page answers, and the turn ends with a Stop
//! on the page. A page that loads again and an app that quits stop the turns of the page. The harness is a script
//! that acts as Claude Code, found on the PATH of the app; the `dashql` command is the real one.
//!
//! The cases use the one port of the origin, they run one after the other.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

#[path = "support/app.rs"]
mod app;
use app::{runfile, App, STARTUP};

/// The cases share the port
static PORT: Mutex<()> = Mutex::new(());

const WORKBOOK: &str = "wb-agent-test";

/// Claude Code as far as the reader of its output goes: it lists the scripts with `dashql`, or with `sleep` in the
/// prompt runs until it is killed, deaf to SIGTERM
const FAKE_CLAUDE: &str = r#"#!/bin/sh
echo $$ > "$PWD/pid.txt"
case "$*" in *sleep*) trap '' TERM; while true; do sleep 1; done;; esac
echo '{"type":"system","subtype":"init","session_id":"c-1"}'
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"dashql scripts"}}]}}'
OUT=$(dashql scripts 2>&1 | head -1)
echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}'
printf '{"type":"result","subtype":"success","result":"scripts: %s"}\n' "$OUT"
"#;

/// A folder of the test with the fake harness in `bin`
fn harness_folder() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("agent-app-test-{}", std::process::id()));
    let bin = dir.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let claude = bin.join("claude");
    std::fs::write(&claude, FAKE_CLAUDE).unwrap();
    std::fs::set_permissions(&claude, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    dir
}

/// The app with the page ready, the `dashql` command for its agents and the fake harness on its PATH. Without SHELL
/// the host keeps the PATH of its environment, the login shell of the user would find the real harnesses
fn ready(harnesses: &Path) -> App {
    let cli = format!("--dashql-cli={}", runfile("DASHQL_CLI").display());
    let path = format!("{}:/usr/bin:/bin", harnesses.join("bin").display());
    let app = App::start_with(&[cli], |command| {
        command.env("PATH", path).env_remove("SHELL");
    });
    let startup = app.wait_for("__DASHQL_STARTUP__", STARTUP, |v| v.get("passed").is_some());
    assert_eq!(startup["passed"], Value::Bool(true), "the page didn't start: {startup}");
    app
}

/// What the body of an async function in the page returned
fn eval(app: &mut App, body: &str) -> Value {
    app.send(&format!("eval {body}"));
    let value = app.wait_for("__DASHQL_EVAL__", Duration::from_secs(30), |_| true);
    assert!(value.get("error").is_none(), "the page failed: {value}");
    value
}

/// The folder of the workbook in the data of the app, which runs on a folder of the tests
fn workbook_folder(app: &App) -> PathBuf {
    std::env::temp_dir().join(format!("dashql-tauri-test-{}", app.pid())).join("agent/workbooks").join(WORKBOOK)
}

/// Listen to the agents in the page and ask
fn ask(app: &mut App, prompt: &str) {
    let question = json!({ "workbookId": WORKBOOK, "harness": "claude", "prompt": prompt });
    eval(
        app,
        &format!(
            "const agent = dashqlHost.agent; globalThis.__agentTest = {{ events: [], calls: [] }}; \
             agent.onEvent(e => __agentTest.events.push(e)); agent.onCall(c => __agentTest.calls.push(c)); \
             await agent.ask({question}); return true"
        ),
    );
}

fn alive(pid: &str) -> bool {
    Command::new("kill").args(["-0", pid]).status().is_ok_and(|status| status.success())
}

/// The pid of the harness of the turn, once it started
fn harness_pid(folder: &Path) -> String {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Ok(pid) = std::fs::read_to_string(folder.join("pid.txt")) {
            if !pid.trim().is_empty() {
                return pid.trim().to_string();
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("the harness didn't start in {}", folder.display());
}

/// Wait until the process is gone, the grace before SIGKILL is 3 s
fn wait_gone(pid: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if !alive(pid) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("the harness {pid} still runs");
}

#[test]
fn a_question_runs_the_harness_whose_calls_the_page_answers() {
    let _port = PORT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let harnesses = harness_folder();
    let mut app = ready(&harnesses);
    let info = eval(&mut app, "return await dashqlHost.agent.info()");
    let claude = info["harnesses"].as_array().unwrap().iter().find(|h| h["id"] == "claude").cloned();
    assert_eq!(claude, Some(json!({ "id": "claude", "available": true })), "{info}");

    ask(&mut app, "list the scripts");
    let deadline = Instant::now() + Duration::from_secs(30);
    let events = loop {
        let events = eval(&mut app, "return __agentTest.events");
        if events.as_array().unwrap().iter().any(|e| e["event"]["event"] == "Stop") {
            break events;
        }
        assert!(Instant::now() < deadline, "the turn didn't end: {events}");
        std::thread::sleep(Duration::from_millis(250));
    };
    let calls = eval(&mut app, "return __agentTest.calls");
    let call = &calls[0];
    assert_eq!((&call["workbookId"], &call["command"]), (&json!(WORKBOOK), &json!("scripts")), "{calls}");
    // The page answered the call, its answer is in the final message of the agent
    let stop = events.as_array().unwrap().iter().find(|e| e["event"]["event"] == "Stop").unwrap();
    assert_eq!(stop["workbookId"], WORKBOOK);
    let message = stop["event"]["message"].as_str().unwrap_or_default();
    assert!(message.starts_with("scripts: ") && message.len() > "scripts: ".len(), "{stop}");
    assert!(stop["event"]["error"].is_null(), "{stop}");
    // The conversation of the page is kept in the folder of the workbook
    eval(&mut app, &format!("await dashqlHost.agent.writeConversation('{WORKBOOK}', {{ turns: [1] }}); return true"));
    let kept = eval(&mut app, &format!("return await dashqlHost.agent.readConversation('{WORKBOOK}')"));
    assert_eq!(kept, json!({ "turns": [1] }));
    app.quit();
    let _ = std::fs::remove_dir_all(&harnesses);
}

#[test]
fn a_page_that_loads_again_stops_its_turns() {
    let _port = PORT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let harnesses = harness_folder();
    let mut app = ready(&harnesses);
    ask(&mut app, "sleep");
    let pid = harness_pid(&workbook_folder(&app));
    assert!(alive(&pid));
    eval(&mut app, "setTimeout(() => location.reload(), 100); return true");
    wait_gone(&pid);
    app.quit();
    let _ = std::fs::remove_dir_all(&harnesses);
}

#[test]
fn quitting_stops_the_turns() {
    let _port = PORT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let harnesses = harness_folder();
    let mut app = ready(&harnesses);
    ask(&mut app, "sleep");
    let pid = harness_pid(&workbook_folder(&app));
    app.send("terminate");
    let status = app.wait_exit(Duration::from_secs(20)).expect("the app still runs after the quit");
    assert!(status.success(), "the app ended with {status}");
    assert!(!alive(&pid), "the harness {pid} outlived the app");
    let _ = std::fs::remove_dir_all(&harnesses);
}
