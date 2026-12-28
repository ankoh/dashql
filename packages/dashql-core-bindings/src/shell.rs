//! The wasm-bindgen API of the shell. It drives a `ShellSession`.
//!
//! A shell takes a `Catalog` of this module, it parses its prompts with a script on it. Nothing here reaches a
//! database: `submit` hands the query or the dot command of a prompt to the host, which runs it
//! (`packages/dashql-app/src/shell/terminal/api.ts`).

use crate::Catalog;
use dashql_core_shell::{CommandCompletion, PromptInfo, ShellSession, SubmittedPrompt};
use wasm_bindgen::prelude::*;

/// What a prompt is
#[wasm_bindgen]
pub struct ShellPromptInfo {
    /// The core prompt info
    inner: PromptInfo,
}

#[wasm_bindgen]
impl ShellPromptInfo {
    /// Is the prompt a dot command?
    #[wasm_bindgen(getter, js_name = isCommand)]
    pub fn is_command(&self) -> bool {
        self.inner.is_command
    }

    /// Does Enter submit the prompt?
    #[wasm_bindgen(getter, js_name = isComplete)]
    pub fn is_complete(&self) -> bool {
        self.inner.is_complete
    }
}

/// The completion of the name of a dot command
#[wasm_bindgen]
pub struct ShellCommandCompletion {
    /// The core completion
    inner: CommandCompletion,
}

#[wasm_bindgen]
impl ShellCommandCompletion {
    /// The prompt with the completed name
    #[wasm_bindgen(getter)]
    pub fn text(&self) -> String {
        self.inner.text.clone()
    }

    /// The matching commands with their dots, if more than one matches
    #[wasm_bindgen(getter)]
    pub fn candidates(&self) -> Vec<String> {
        self.inner.candidates.clone()
    }
}

/// The query or the dot command of a submitted prompt
#[wasm_bindgen]
pub struct ShellSubmittedPrompt {
    /// The core prompt
    inner: SubmittedPrompt,
}

#[wasm_bindgen]
impl ShellSubmittedPrompt {
    /// Is it a dot command? Otherwise it is a query.
    #[wasm_bindgen(getter, js_name = isCommand)]
    pub fn is_command(&self) -> bool {
        matches!(self.inner, SubmittedPrompt::Command(_))
    }

    /// The query without its trailing semicolon, or the dot command with its arguments, starting with a dot
    #[wasm_bindgen(getter)]
    pub fn text(&self) -> String {
        match &self.inner {
            SubmittedPrompt::Query(text) | SubmittedPrompt::Command(text) => text.clone(),
        }
    }
}

/// A shell session on a catalog
#[wasm_bindgen]
pub struct Shell {
    /// The shell session
    inner: ShellSession,
}

#[wasm_bindgen]
impl Shell {
    /// Create a shell on a catalog, its tables of results are `columns` characters wide
    #[wasm_bindgen(constructor)]
    pub fn new(catalog: &Catalog, columns: u32) -> Shell {
        let shared = catalog.shared();
        let inner = ShellSession::new(&shared.borrow(), columns);
        Shell { inner }
    }

    /// The width of the tables of results in characters
    pub fn resize(&mut self, columns: u32) {
        self.inner.resize(columns);
    }

    /// Register dot commands, one name per line. False if a name is invalid.
    #[wasm_bindgen(js_name = setCommands)]
    pub fn set_commands(&mut self, commands: &str) -> bool {
        self.inner.set_commands(commands)
    }

    /// What a prompt is: a dot command, and whether Enter submits it
    #[wasm_bindgen(js_name = promptInfo)]
    pub fn prompt_info(&mut self, text: &str) -> ShellPromptInfo {
        ShellPromptInfo { inner: self.inner.prompt_info(text) }
    }

    /// Complete the name of the dot command of a prompt
    #[wasm_bindgen(js_name = completeCommand)]
    pub fn complete_command(&self, text: &str) -> ShellCommandCompletion {
        ShellCommandCompletion { inner: self.inner.complete_command(text) }
    }

    /// The previous entry of the history for the prompt, undefined at the oldest entry
    #[wasm_bindgen(js_name = historyPrevious)]
    pub fn history_previous(&mut self, text: &str) -> Option<String> {
        self.inner.history_previous(text)
    }

    /// The next entry of the history for the prompt, the draft after the newest one, undefined if the prompt shows no
    /// entry
    #[wasm_bindgen(js_name = historyNext)]
    pub fn history_next(&mut self, text: &str) -> Option<String> {
        self.inner.history_next(text)
    }

    /// The history as length-prefixed (u32 little-endian) UTF-8 entries
    #[wasm_bindgen(js_name = exportHistory)]
    pub fn export_history(&self) -> Vec<u8> {
        self.inner.export_history()
    }

    /// Replace the history with exported entries. False if the data is invalid.
    #[wasm_bindgen(js_name = importHistory)]
    pub fn import_history(&mut self, data: &[u8]) -> bool {
        self.inner.import_history(data)
    }

    /// The query or the dot command of a prompt, the history remembers the prompt. Throws if it is neither.
    pub fn submit(&mut self, prompt: &str) -> Result<ShellSubmittedPrompt, JsError> {
        let inner = self.inner.submit(prompt).map_err(|error| JsError::new(&error))?;
        Ok(ShellSubmittedPrompt { inner })
    }

    /// Draw rows, an Arrow IPC stream or file, as a table that fits the width of the shell
    #[wasm_bindgen(js_name = renderTable)]
    pub fn render_table(&self, rows: &[u8]) -> Result<String, JsError> {
        self.inner.render_table(rows).map_err(|error| JsError::new(&error))
    }
}
