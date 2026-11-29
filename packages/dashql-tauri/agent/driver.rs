//! The agent host of the app without the app, for the agent integration tests of //tests/agents
//! (tests/agents/dashql_app.mjs): the test is the page, it talks to the host in JSON lines over stdin and stdout.
//!
//! In, one object per line:
//! - first `{ "op": "start", "root", "dashqlBinary", "env", "searchPath" }`
//! - `{ "id", "op": "info" }`, `{ "id", "op": "ask", "question": { workbookId, harness, prompt } }`,
//!   `{ "id", "op": "stop", "workbookId" }`, `{ "id", "op": "close" }`: answered with `{ "id", "ok" }` or
//!   `{ "id", "error" }`, close ends the driver
//! - `{ "op": "reply", "reply": { callId, out?, err?, exit? } }`: the answer of the page to a call, not answered
//!
//! Out, besides the answers: `{ "type": "event", "workbookId", "event" }`, `{ "type": "call", "call" }` and
//! `{ "type": "cancelCall", "callId" }`, what the page of the app gets over its Channel.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::Arc;

use agent_host::harness::KILL_GRACE;
use agent_host::{AgentCall, AgentEvent, AgentHost, AgentHostOptions, AgentPage, AgentQuestion};
use serde_json::{json, Value};
use tokio::sync::mpsc;

/// Write a line to stdout, whole: the lines come from the tasks of the host and of the driver
fn emit(line: &Value) {
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{line}").and_then(|_| stdout.flush());
}

fn answer(id: &Value, result: Result<Value, String>) {
    emit(&match result {
        Ok(ok) => json!({ "id": id, "ok": ok }),
        Err(error) => json!({ "id": id, "error": error }),
    });
}

/// The test, as the page
struct LinesPage;

impl AgentPage for LinesPage {
    fn event(&self, workbook_id: &str, event: &AgentEvent) {
        emit(&json!({ "type": "event", "workbookId": workbook_id, "event": event.to_json() }));
    }

    fn call(&self, call: &AgentCall) {
        emit(&json!({ "type": "call", "call": call.to_json() }));
    }

    fn cancel_call(&self, call_id: u64) {
        emit(&json!({ "type": "cancelCall", "callId": call_id }));
    }
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

/// The host of the start line
fn start(line: &Value) -> Result<AgentHost, String> {
    if line.get("op").and_then(Value::as_str) != Some("start") {
        return Err("the first line starts the host".into());
    }
    let root = text(line, "root").ok_or("start needs a root")?;
    let binary = text(line, "dashqlBinary").ok_or("start needs the dashql command")?;
    let env = line.get("env").cloned().ok_or("start needs an env")?;
    let env: HashMap<String, String> = serde_json::from_value(env).map_err(|e| format!("the env of start: {e}"))?;
    let search_path = text(line, "searchPath").ok_or("start needs a search path")?;
    Ok(AgentHost::new(AgentHostOptions {
        root: PathBuf::from(root),
        dashql_binary: PathBuf::from(binary),
        env,
        search_path: Some(search_path),
        kill_grace: KILL_GRACE,
    }))
}

async fn drive(mut lines: mpsc::UnboundedReceiver<Value>) -> Result<(), String> {
    let first = lines.recv().await.ok_or("stdin ended before start")?;
    let host = start(&first)?;
    let page: Arc<dyn AgentPage> = Arc::new(LinesPage);
    while let Some(line) = lines.recv().await {
        let id = line.get("id").cloned().unwrap_or(Value::Null);
        let (host, page) = (host.clone(), page.clone());
        match line.get("op").and_then(Value::as_str).unwrap_or_default() {
            "info" => {
                tokio::spawn(async move { answer(&id, Ok(host.info().await)) });
            }
            "ask" => {
                let question = line.get("question").cloned().unwrap_or(Value::Null);
                tokio::spawn(async move {
                    let fields = (text(&question, "workbookId"), text(&question, "harness"), text(&question, "prompt"));
                    let result = match fields {
                        (Some(workbook_id), Some(harness), Some(prompt)) => {
                            host.ask(AgentQuestion { workbook_id, harness, prompt }, page).await.map(|()| Value::Null)
                        }
                        _ => Err("Rejected agent request".into()),
                    };
                    answer(&id, result);
                });
            }
            "stop" => {
                let workbook_id = text(&line, "workbookId").unwrap_or_default();
                tokio::spawn(async move {
                    host.stop(&workbook_id).await;
                    answer(&id, Ok(Value::Null));
                });
            }
            "reply" => host.reply(&page, line.get("reply").unwrap_or(&Value::Null)),
            "close" => {
                host.close().await;
                answer(&id, Ok(Value::Null));
                return Ok(());
            }
            other => answer(&id, Err(format!("unknown op {other}"))),
        }
    }
    // The test went away
    host.close().await;
    Ok(())
}

fn main() {
    let (send, lines) = mpsc::unbounded_channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            match serde_json::from_str::<Value>(&line) {
                Ok(value) => {
                    if send.send(value).is_err() {
                        break;
                    }
                }
                Err(error) => eprintln!("[agent_driver] not JSON: {error}"),
            }
        }
    });
    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("[agent_driver] no runtime: {error}");
            std::process::exit(1);
        }
    };
    if let Err(error) = runtime.block_on(drive(lines)) {
        eprintln!("[agent_driver] {error}");
        std::process::exit(1);
    }
}
