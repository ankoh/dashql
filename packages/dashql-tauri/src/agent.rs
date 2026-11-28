//! The agents for the page (docs/wip/tauri_migration.md, phase 2, `agent`): agent_host of agent/ runs the turns, this
//! binds them to the page of the main window, as main.ts of Electron does, see docs/design/agent_integration.md.
//!
//! The page attaches once with `agent.attach`, its Channel gets the events of the turns and the calls of their agents.
//! A page that loads again or attaches again is another page: the turns of the old one stop, the new one knows nothing
//! of them.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use agent_host::{AgentCall, AgentEvent, AgentHost, AgentHostOptions, AgentPage, AgentQuestion, Harness};
use serde_json::{json, Value};
use tauri::ipc::Channel;

/// How long a quit waits for the turns to stop, a stopped harness gets KILL_GRACE before SIGKILL
const CLOSE_TIMEOUT: Duration = Duration::from_secs(10);

/// The page of the main window, the Channel of its `agent.attach`
struct TauriPage {
    channel: Channel<Value>,
}

impl AgentPage for TauriPage {
    fn event(&self, workbook_id: &str, event: &AgentEvent) {
        let _ = self.channel.send(json!({ "type": "agentEvent", "workbookId": workbook_id, "event": event.to_json() }));
    }

    fn call(&self, call: &AgentCall) {
        let _ = self.channel.send(json!({ "type": "agentCall", "call": call.to_json() }));
    }

    fn cancel_call(&self, call_id: u64) {
        let _ = self.channel.send(json!({ "type": "agentCallCancel", "callId": call_id }));
    }
}

/// The agents of the app, without a host if the app has no `dashql` command for them
pub struct Agents {
    host: Option<AgentHost>,
    page: Mutex<Option<Arc<dyn AgentPage>>>,
}

/// The `dashql` command that the agents call: `--dashql-cli=<path>`, else the one in the resources of the bundle
pub fn dashql_binary(switch: Option<&Path>, resources: Option<&Path>) -> Option<PathBuf> {
    if let Some(binary) = switch {
        return Some(std::path::absolute(binary).unwrap_or_else(|_| binary.to_path_buf()));
    }
    resources.map(|resources| resources.join("bin").join("dashql")).filter(|binary| binary.is_file())
}

/// What a host without agents answers
fn unavailable() -> Value {
    let harnesses: Vec<Value> =
        Harness::ALL.iter().map(|harness| json!({ "id": harness.id(), "available": false })).collect();
    json!({ "harnesses": harnesses })
}

/// The string argument at `index`
fn string_arg(args: &Value, index: usize) -> Result<&str, String> {
    args.get(index).and_then(Value::as_str).ok_or_else(|| "Rejected agent request".to_string())
}

impl Agents {
    /// The agents with their folder under `root`, `<data>/DashQL/agent`
    pub fn new(root: PathBuf, binary: Option<PathBuf>) -> Agents {
        Agents {
            host: binary.map(|binary| AgentHost::new(AgentHostOptions::new(root, binary))),
            page: Mutex::default(),
        }
    }

    fn page(&self) -> MutexGuard<'_, Option<Arc<dyn AgentPage>>> {
        self.page.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn host(&self) -> Result<&AgentHost, String> {
        self.host.as_ref().ok_or_else(|| "This build of DashQL runs no agents".to_string())
    }

    fn attached(&self) -> Result<Arc<dyn AgentPage>, String> {
        self.page().clone().ok_or_else(|| "The page attached no agents".to_string())
    }

    /// The page went away, it loads again: its turns stop
    pub fn detach(&self) {
        let (Some(page), Some(host)) = (self.page().take(), self.host.clone()) else { return };
        tauri::async_runtime::spawn(async move { host.detach(&page).await });
    }

    /// Stop the turns and the server, when the app quits
    pub fn close(&self) {
        let Some(host) = self.host.clone() else { return };
        // The timer of the timeout needs the runtime, it is made in it
        let closed =
            tauri::async_runtime::block_on(async move { tokio::time::timeout(CLOSE_TIMEOUT, host.close()).await });
        if closed.is_err() {
            eprintln!("[dashql] the agents did not stop in time");
        }
    }

    /// The ops `agent.*` of the page, `agent.writeFile` goes over the bytes route
    pub async fn call(&self, operation: &str, args: &Value, channel: Channel<Value>) -> Result<Value, String> {
        match operation {
            "attach" => {
                let page: Arc<dyn AgentPage> = Arc::new(TauriPage { channel });
                let previous = self.page().replace(page);
                if let (Some(previous), Some(host)) = (previous, &self.host) {
                    host.detach(&previous).await;
                }
                Ok(Value::Null)
            }
            "info" => Ok(match &self.host {
                Some(host) => host.info().await,
                None => unavailable(),
            }),
            "ask" => {
                let request = args.get(0).ok_or("Rejected agent request")?;
                let field = |name: &str| request.get(name).and_then(Value::as_str).map(str::to_string);
                let (Some(workbook_id), Some(harness), Some(prompt)) =
                    (field("workbookId"), field("harness"), field("prompt"))
                else {
                    return Err("Rejected agent request".into());
                };
                let page = self.attached()?;
                self.host()?.ask(AgentQuestion { workbook_id, harness, prompt }, page).await?;
                Ok(Value::Null)
            }
            "stop" => {
                if let Some(host) = &self.host {
                    host.stop(string_arg(args, 0)?).await;
                }
                Ok(Value::Null)
            }
            "forget" => {
                if let Some(host) = &self.host {
                    host.forget(string_arg(args, 0)?).await?;
                }
                Ok(Value::Null)
            }
            "readConversation" => match &self.host {
                Some(host) => host.read_conversation(string_arg(args, 0)?).await,
                None => Ok(Value::Null),
            },
            "writeConversation" => {
                let workbook_id = string_arg(args, 0)?;
                self.host()?.write_conversation(workbook_id, args.get(1).unwrap_or(&Value::Null)).await?;
                Ok(Value::Null)
            }
            "reply" => {
                let reply = args.get(0).filter(|reply| reply.is_object()).ok_or("Rejected agent request")?;
                if let (Some(host), Some(page)) = (&self.host, self.page().clone()) {
                    host.reply(&page, reply);
                }
                Ok(Value::Null)
            }
            _ => Err(format!("unknown op agent.{operation}")),
        }
    }

    /// `agent.writeFile` of the bytes route: `{ workbookId, kind, name }` and the data, returns the path in the folder
    pub fn write_file(&self, args: &Value, data: &[u8]) -> Result<Value, String> {
        let file = args.get(0).ok_or("Rejected agent request")?;
        let field = |name: &str| file.get(name).and_then(Value::as_str).ok_or("Rejected agent request");
        let (workbook_id, kind, name) = (field("workbookId")?, field("kind")?, field("name")?);
        let page = self.attached()?;
        Ok(json!(self.host()?.write_file(&page, workbook_id, kind, name, data)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_switch_names_the_command_else_the_bundle_has_it() {
        let folder = std::env::temp_dir().join(format!("dashql-agent-binary-{}", std::process::id()));
        std::fs::create_dir_all(folder.join("bin")).unwrap();
        assert_eq!(dashql_binary(None, Some(&folder)), None);
        std::fs::write(folder.join("bin/dashql"), b"").unwrap();
        assert_eq!(dashql_binary(None, Some(&folder)), Some(folder.join("bin/dashql")));
        assert_eq!(dashql_binary(Some(Path::new("/x/dashql")), Some(&folder)), Some(PathBuf::from("/x/dashql")));
        assert!(dashql_binary(Some(Path::new("rel/dashql")), None).unwrap().is_absolute());
        assert_eq!(dashql_binary(None, None), None);
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn without_a_command_no_harness_is_available() {
        let info = unavailable();
        let harnesses = info["harnesses"].as_array().unwrap();
        assert_eq!(harnesses.len(), Harness::ALL.len());
        assert!(harnesses.iter().all(|harness| harness["available"] == false));
        assert_eq!(harnesses[0]["id"], "claude");
    }
}
