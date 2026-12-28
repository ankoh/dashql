//! The DashQL shell: the history of its prompts, the check whether a prompt is a complete statement, dot commands,
//! and the tables of the first rows of results.
//!
//! The host edits the prompt, the shell decides what a submitted prompt is: [`ShellSession::submit`] returns the query
//! or the dot command, which the host runs.
//!
//! The session does not own its catalog, it parses its prompts with a script on the catalog (see [`ShellSession`]).
//!
//! The commands themselves run in the host. The rules of `\extension` are here as well (see [`extensions`]).

pub mod arrow_renderer;
pub mod extensions;
mod session;
pub mod unicode;

pub use arrow_renderer::ArrowRenderer;
pub use session::{CommandCompletion, ShellSession};

/// What a prompt is
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PromptInfo {
    /// Is the prompt a dot command? The host offers no SQL assistance for it.
    pub is_command: bool,
    /// Does Enter submit the prompt? A dot command on one line or a single statement that ends with a semicolon.
    pub is_complete: bool,
}

/// A submitted prompt, the host runs it
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SubmittedPrompt {
    /// A query without its trailing semicolon
    Query(String),
    /// A dot command with its arguments, it starts with a dot
    Command(String),
}
