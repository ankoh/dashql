//! The agents of the app, src/agent/ of Electron (docs/wip/tauri_migration.md, phase 2, `agent`): a question on a
//! workbook runs a harness of the machine headless in the folder of the workbook, the `dashql` commands of its agent
//! call the page through the agent server, see docs/design/agent_integration.md. Nothing here needs Tauri: src/agent.rs
//! binds it to the page, and //tests/agents runs it with real harnesses through agent/driver.rs.
//!
//! - server.rs: the loopback server of the calls of the `dashql` commands
//! - harness.rs: the programs, arguments and processes of the harnesses
//! - host.rs: the turns, the folders of the workbooks, the conversations
//! - readers.rs, a crate of its own: the output of the harnesses

pub mod harness;
mod host;
pub mod server;

pub use agent_readers::{AgentEvent, Harness};
pub use host::{AgentCall, AgentHost, AgentHostOptions, AgentPage, AgentQuestion, FileKind};
