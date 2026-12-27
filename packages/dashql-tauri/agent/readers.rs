//! The readers of the output of a harness that the app runs headless (docs/wip/tauri_migration.md, phase 2, `agent`),
//! like packages/dashql-native/src/agent/readers.ts of Electron: Claude Code (`-p --output-format stream-json`), Codex
//! (`exec --json`) and opencode (`run --format json`), one JSON object per line. They tell the steps of a turn, the
//! session of the harness to resume and the final message, see docs/design/agent_integration.md.
//!
//! - Only the lines, no processes: the host spawns the harness and feeds its stdout line by line.
//! - The events have the shapes of `DashQLAgentEvent` of packages/dashql-app/types/host.d.ts.
//! - Lengths count chars where JavaScript counts UTF-16 units, the same for all but the astral planes.

use std::collections::HashMap;
use std::path::Path;

use serde_json::{json, Map, Value};

/// A harness that the app can run
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Harness {
    Claude,
    Codex,
    Opencode,
}

impl Harness {
    /// The harnesses that the app knows, `HARNESSES` of harness.ts
    pub const ALL: [Harness; 3] = [Harness::Claude, Harness::Codex, Harness::Opencode];

    /// The id that the page names it by
    pub fn id(self) -> &'static str {
        match self {
            Harness::Claude => "claude",
            Harness::Codex => "codex",
            Harness::Opencode => "opencode",
        }
    }

    pub fn parse(value: &str) -> Option<Harness> {
        Harness::ALL.into_iter().find(|harness| harness.id() == value)
    }

    /// The program on the PATH
    pub fn program(self) -> &'static str {
        self.id()
    }
}

/// What a turn of a harness did, the shape of `DashQLAgentEvent` of packages/dashql-app/types/host.d.ts
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AgentEvent {
    PreToolUse {
        status: String,
        tool_use_id: Option<String>,
    },
    /// `error` only if the tool failed
    PostToolUse {
        status: String,
        tool_use_id: Option<String>,
        error: Option<String>,
    },
    Say {
        text: String,
    },
    /// `interrupted` if the question was stopped, the error is null then
    Stop {
        message: Option<String>,
        error: Option<String>,
        interrupted: bool,
    },
}

impl AgentEvent {
    pub fn to_json(&self) -> Value {
        match self {
            AgentEvent::PreToolUse { status, tool_use_id } => {
                json!({ "event": "PreToolUse", "status": status, "toolUseId": tool_use_id })
            }
            AgentEvent::PostToolUse { status, tool_use_id, error } => {
                let mut event = Map::new();
                event.insert("event".into(), "PostToolUse".into());
                event.insert("status".into(), status.as_str().into());
                event.insert("toolUseId".into(), tool_use_id.as_deref().into());
                if let Some(error) = error {
                    event.insert("error".into(), error.as_str().into());
                }
                Value::Object(event)
            }
            AgentEvent::Say { text } => json!({ "event": "Say", "text": text }),
            AgentEvent::Stop { message, error, interrupted: true } => {
                json!({ "event": "Stop", "message": message, "error": error, "interrupted": true })
            }
            AgentEvent::Stop { message, error, interrupted: false } => {
                json!({ "event": "Stop", "message": message, "error": error })
            }
        }
    }
}

/// What a reader tells while the harness runs
pub trait ReaderSink {
    /// A tool started or ended, a `PreToolUse` or `PostToolUse`
    fn tool(&mut self, event: AgentEvent);
    /// A text of the agent, between its tools or its final message
    fn say(&mut self, text: &str);
    /// The id of the session of the harness, to resume it with the next question
    fn session(&mut self, id: &str);
}

/// How a run ended: the final message of the agent, the error of a failed run
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReaderOutcome {
    pub message: String,
    pub error: Option<String>,
}

/// Reads the output of a harness line by line
pub trait HarnessReader: Send {
    fn line(&mut self, line: &str, sink: &mut dyn ReaderSink);
    /// The outcome once the process exited, with its exit code (None if a signal ended it) and the end of its stderr
    fn finish(&mut self, exit_code: Option<i32>, stderr: &str) -> ReaderOutcome;
}

/// The longest status line
const MAX_STATUS: usize = 160;

/// The first line of a text, cut to the length of a status line
pub fn status_line(text: &str) -> String {
    let line = text.trim().split('\n').next().unwrap_or("").trim();
    if line.chars().count() > MAX_STATUS {
        let mut cut: String = line.chars().take(MAX_STATUS - 1).collect();
        cut.push('…');
        cut
    } else {
        line.to_string()
    }
}

fn parse_object(line: &str) -> Option<Value> {
    serde_json::from_str::<Value>(line).ok().filter(Value::is_object)
}

/// The value at a path of keys, None if there is none or it is null
fn field<'a>(value: Option<&'a Value>, keys: &[&str]) -> Option<&'a Value> {
    let mut current = value?;
    for key in keys {
        current = current.as_object()?.get(*key)?;
    }
    (!current.is_null()).then_some(current)
}

fn text<'a>(value: Option<&'a Value>, keys: &[&str]) -> Option<&'a str> {
    field(value, keys)?.as_str()
}

fn as_array(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// A number as JavaScript prints it
fn js_number(value: &Value) -> String {
    if let Some(number) = value.as_i64() {
        return number.to_string();
    }
    match value.as_f64() {
        Some(number) if number.fract() == 0.0 && number.abs() < 1e15 => format!("{}", number as i64),
        Some(number) => number.to_string(),
        None => value.to_string(),
    }
}

/// The message of an error that a harness reports. Codex passes the JSON body of a failed API call as the message.
pub fn error_message(message: &str) -> String {
    let body = parse_object(message);
    text(body.as_ref(), &["error", "message"]).or(text(body.as_ref(), &["message"])).unwrap_or(message).to_string()
}

fn exit_error(exit_code: Option<i32>, stderr: &str) -> String {
    let detail = status_line(stderr);
    let status = match exit_code {
        None => "was killed".to_string(),
        Some(code) => format!("exited with code {code}"),
    };
    if detail.is_empty() {
        format!("The harness {status}")
    } else {
        format!("The harness {status}: {detail}")
    }
}

/// The outcome of a run that reported its own error, or that exited
fn outcome(message: String, error: Option<String>, exit_code: Option<i32>, stderr: &str) -> ReaderOutcome {
    if error.is_some() {
        return ReaderOutcome { message, error };
    }
    let error = if exit_code == Some(0) { None } else { Some(exit_error(exit_code, stderr)) };
    ReaderOutcome { message, error }
}

/// What follows a prefix and at least one whitespace, `<prefix>\s+`
fn after_space<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let rest = text.strip_prefix(prefix)?;
    let trimmed = rest.trim_start();
    (trimmed.len() < rest.len()).then_some(trimmed)
}

/// The quote and the command of `(/usr/bin/|/bin/)(ba|z)sh -lc '<command>'`
fn shell_command(command: &str) -> Option<(char, &str)> {
    let rest = command.strip_prefix("/usr/bin/").or(command.strip_prefix("/bin/")).unwrap_or(command);
    let rest = rest.strip_prefix("ba").or(rest.strip_prefix('z')).unwrap_or(rest);
    let rest = after_space(rest, "sh")?;
    let rest = after_space(rest, "-lc").or(after_space(rest, "-c"))?;
    let quote = rest.chars().next().filter(|quote| *quote == '\'' || *quote == '"')?;
    Some((quote, rest.strip_prefix(quote)?.strip_suffix(quote)?))
}

/// The command of a shell that Codex wraps it into, `bash -lc '<command>'`
fn unwrap_shell(command: &str) -> String {
    match shell_command(command.trim()) {
        Some(('\'', inner)) => inner.replace("'\\''", "'"),
        Some((_, inner)) => {
            // `\"`, `\\`, `\$` and `\`` within double quotes
            let mut unescaped = String::with_capacity(inner.len());
            let mut chars = inner.chars().peekable();
            while let Some(c) = chars.next() {
                match chars.peek() {
                    Some(&next) if c == '\\' && matches!(next, '"' | '\\' | '$' | '`') => {
                        unescaped.push(next);
                        chars.next();
                    }
                    _ => unescaped.push(c),
                }
            }
            unescaped
        }
        None => command.to_string(),
    }
}

/// The files of a patch of Codex, `*** Update File: <path>`
fn patch_files_of(patch: &str) -> Vec<String> {
    patch
        .split(['\n', '\r', '\u{2028}', '\u{2029}'])
        .filter_map(|line| {
            let rest = line.strip_prefix("*** ")?;
            let rest = ["Add", "Update", "Delete"].into_iter().find_map(|kind| rest.strip_prefix(kind))?;
            let file = rest.strip_prefix(" File: ").filter(|file| !file.is_empty())?;
            Some(file.trim().to_string())
        })
        .collect()
}

/// A line without `cd <folder> && ` in front, the quotes of the folder optional
fn without_cd<'a>(line: &'a str, folder: &str) -> Option<&'a str> {
    let rest = after_space(line, "cd")?;
    let quote = rest.chars().next().filter(|quote| *quote == '"' || *quote == '\'');
    let rest = match quote {
        Some(quote) => rest.strip_prefix(quote)?.strip_prefix(folder)?,
        None => rest.strip_prefix(folder)?,
    };
    let rest = rest.strip_prefix('/').unwrap_or(rest);
    let rest = match quote {
        Some(quote) => rest.strip_prefix(quote)?,
        None => rest,
    };
    Some(rest.trim_start().strip_prefix("&&")?.trim_start())
}

/// The paths in a text as the page shows them: relative to the folder of the workbook, where the harness runs
fn short_paths(line: &str, folder: &str) -> String {
    if folder.chars().count() <= 1 {
        return line.to_string();
    }
    let prefix = if folder.ends_with('/') { folder.to_string() } else { format!("{folder}/") };
    let folder = prefix.strip_suffix('/').unwrap_or(&prefix);
    // `cd <folder> && ` in front of a command says nothing
    without_cd(line, folder).unwrap_or(line).replace(&prefix, "")
}

/// Is a step one that the page tells better itself? The page answers every `dashql` command with a step of its own,
/// and Claude Code writes the texts of scripts into `input/` for them.
pub fn is_plumbing_step(status: &str) -> bool {
    let command =
        status.strip_prefix("dashql").is_some_and(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace));
    let script = ["Write ", "Edit ", "MultiEdit "]
        .into_iter()
        .any(|tool| status.strip_prefix(tool).is_some_and(|rest| rest.starts_with("input/")));
    command || script
}

/// What a tool does, in one line: the command of a shell, else the tool with its file, pattern, query, URL or
/// description, else the tool
pub fn tool_status(tool: &str, input: Option<&Value>, folder: &str) -> String {
    let command = text(input, &["command"]).or(text(input, &["cmd"])).or(input.and_then(Value::as_str));
    if let Some(command) = command {
        if command.trim_start().starts_with("*** Begin Patch") {
            return status_line(&short_paths(&format!("{tool} {}", patch_files_of(command).join(", ")), folder));
        }
        return status_line(&short_paths(&unwrap_shell(command), folder));
    }
    let file = ["file_path", "filePath", "notebook_path"].into_iter().find_map(|key| text(input, &[key]));
    if let Some(file) = file {
        return status_line(&format!("{tool} {}", short_paths(file, folder)));
    }
    let subject = ["pattern", "query", "url", "description", "path"].into_iter().find_map(|key| text(input, &[key]));
    if let Some(subject) = subject {
        return status_line(&format!("{tool} {}", short_paths(subject, folder)));
    }
    status_line(tool)
}

/// The text of the content of a tool result of Claude Code, a string or text blocks
fn result_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(content)) => content.clone(),
        Some(Value::Array(blocks)) => blocks.iter().map(|block| text(Some(block), &["text"]).unwrap_or("")).collect(),
        _ => String::new(),
    }
}

/// Reads `claude -p --output-format stream-json --verbose`: system init, assistant messages with tool uses, user
/// messages with tool results, the result
pub struct ClaudeReader {
    folder: String,
    message: String,
    error: Option<String>,
    /// The subtype of a failed result without a text, the error comes from stderr then
    failed: Option<String>,
    /// The status lines of the tools that run, by the id of their use
    open: HashMap<String, String>,
}

impl ClaudeReader {
    pub fn new(folder: &str) -> ClaudeReader {
        ClaudeReader { folder: folder.into(), message: String::new(), error: None, failed: None, open: HashMap::new() }
    }
}

impl HarnessReader for ClaudeReader {
    fn line(&mut self, line: &str, sink: &mut dyn ReaderSink) {
        let Some(event) = parse_object(line) else { return };
        let event = Some(&event);
        match text(event, &["type"]) {
            Some("system") => {
                // Hooks carry a session id before the conversation exists, only init names the conversation
                if let (Some("init"), Some(id)) = (text(event, &["subtype"]), text(event, &["session_id"])) {
                    sink.session(id);
                }
            }
            Some("assistant") => {
                for block in as_array(field(event, &["message", "content"])) {
                    let block = Some(block);
                    match text(block, &["type"]) {
                        Some("text") => {
                            if let Some(said) = text(block, &["text"]).filter(|said| !said.trim().is_empty()) {
                                sink.say(said);
                            }
                        }
                        Some("tool_use") => {
                            let id = text(block, &["id"]).map(str::to_string);
                            let name = text(block, &["name"]).unwrap_or("tool");
                            let status = tool_status(name, field(block, &["input"]), &self.folder);
                            if let Some(id) = &id {
                                self.open.insert(id.clone(), status.clone());
                            }
                            sink.tool(AgentEvent::PreToolUse { status, tool_use_id: id });
                        }
                        _ => {}
                    }
                }
            }
            Some("user") => {
                for block in as_array(field(event, &["message", "content"])) {
                    let block = Some(block);
                    if text(block, &["type"]) != Some("tool_result") {
                        continue;
                    }
                    let id = text(block, &["tool_use_id"]).map(str::to_string);
                    let status = id.as_ref().and_then(|id| self.open.remove(id)).unwrap_or_else(|| "tool".into());
                    let failed = field(block, &["is_error"]) == Some(&Value::Bool(true));
                    let error = failed.then(|| {
                        let error = status_line(&result_text(field(block, &["content"])));
                        if error.is_empty() {
                            "failed".to_string()
                        } else {
                            error
                        }
                    });
                    sink.tool(AgentEvent::PostToolUse { status, tool_use_id: id, error });
                }
            }
            Some("result") => {
                let result = text(event, &["result"]);
                if let Some(result) = result {
                    self.message = result.to_string();
                }
                let subtype = field(event, &["subtype"]);
                let is_error = field(event, &["is_error"]) == Some(&Value::Bool(true));
                if is_error || subtype.is_some_and(|subtype| subtype.as_str() != Some("success")) {
                    match result {
                        Some(result) if !result.is_empty() => self.error = Some(result.to_string()),
                        _ => self.failed = Some(subtype.and_then(Value::as_str).unwrap_or("an error").to_string()),
                    }
                }
            }
            _ => {}
        }
    }

    fn finish(&mut self, exit_code: Option<i32>, stderr: &str) -> ReaderOutcome {
        // E.g. "No conversation found with session ID: ..." on stderr for error_during_execution
        let mut error = self.error.clone();
        if let (None, Some(failed)) = (&error, &self.failed) {
            let detail = status_line(stderr);
            error = Some(if detail.is_empty() { format!("The run ended with {failed}") } else { detail });
        }
        outcome(self.message.clone(), error, exit_code, stderr)
    }
}

/// Reads `codex exec --json`: thread.started, item.started and item.completed, turn.completed, turn.failed, error
pub struct CodexReader {
    folder: String,
    message: String,
    error: Option<String>,
    /// The items that started, by their id, with their status lines
    open: HashMap<String, String>,
}

impl CodexReader {
    pub fn new(folder: &str) -> CodexReader {
        CodexReader { folder: folder.into(), message: String::new(), error: None, open: HashMap::new() }
    }

    /// The status line of an item that is a step, None for the other items
    fn step_of(&self, item: Option<&Value>) -> Option<String> {
        match text(item, &["type"]) {
            Some("command_execution") => {
                let command = Value::from(text(item, &["command"]).unwrap_or(""));
                Some(tool_status("shell", Some(&command), &self.folder))
            }
            Some("file_change") => {
                let paths: Vec<String> = as_array(field(item, &["changes"]))
                    .iter()
                    .filter_map(|change| text(Some(change), &["path"]))
                    .map(|path| short_paths(path, &self.folder))
                    .collect();
                Some(status_line(&format!("Edit {}", paths.join(", "))))
            }
            Some("mcp_tool_call") => Some(status_line(&format!(
                "{}.{}",
                text(item, &["server"]).unwrap_or("mcp"),
                text(item, &["tool"]).unwrap_or("tool")
            ))),
            Some("web_search") => {
                let input = json!({ "query": text(item, &["query"]).unwrap_or("") });
                Some(tool_status("search", Some(&input), &self.folder))
            }
            _ => None,
        }
    }
}

impl HarnessReader for CodexReader {
    fn line(&mut self, line: &str, sink: &mut dyn ReaderSink) {
        let Some(event) = parse_object(line) else { return };
        let event = Some(&event);
        match text(event, &["type"]) {
            Some("thread.started") => {
                if let Some(id) = text(event, &["thread_id"]) {
                    sink.session(id);
                }
            }
            Some("item.started") => {
                let item = field(event, &["item"]);
                let Some(status) = self.step_of(item) else { return };
                let id = text(item, &["id"]).map(str::to_string);
                if let Some(id) = &id {
                    self.open.insert(id.clone(), status.clone());
                }
                sink.tool(AgentEvent::PreToolUse { status, tool_use_id: id });
            }
            Some("item.completed") => {
                let item = field(event, &["item"]);
                if text(item, &["type"]) == Some("agent_message") {
                    if let Some(said) = text(item, &["text"]) {
                        self.message = said.to_string();
                        if !said.trim().is_empty() {
                            sink.say(said);
                        }
                    }
                    return;
                }
                let Some(status) = self.step_of(item) else { return };
                let id = text(item, &["id"]).map(str::to_string);
                // A step that completes without its start, e.g. a change of files, starts and ends at once
                let started = id.as_ref().and_then(|id| self.open.remove(id)).is_some();
                if !started {
                    sink.tool(AgentEvent::PreToolUse { status: status.clone(), tool_use_id: id.clone() });
                }
                let exit_code = field(item, &["exit_code"]).filter(|code| code.is_number());
                let item_status = text(item, &["status"]);
                let failed = matches!(item_status, Some("failed" | "declined"))
                    || exit_code.is_some_and(|code| code.as_f64() != Some(0.0));
                let error = failed.then(|| match exit_code {
                    Some(code) => format!("exit code {}", js_number(code)),
                    None => item_status.unwrap_or("failed").to_string(),
                });
                sink.tool(AgentEvent::PostToolUse { status, tool_use_id: id, error });
            }
            // Codex reports errors that it recovered from, e.g. a stream that it reconnected
            Some("turn.completed") => self.error = None,
            Some("turn.failed") => {
                self.error = Some(error_message(text(event, &["error", "message"]).unwrap_or("The turn failed")));
            }
            Some("error") => {
                self.error = Some(error_message(text(event, &["message"]).unwrap_or("The harness failed")));
            }
            _ => {}
        }
    }

    fn finish(&mut self, exit_code: Option<i32>, stderr: &str) -> ReaderOutcome {
        outcome(self.message.clone(), self.error.clone(), exit_code, stderr)
    }
}

/// Reads `opencode run --format json`: step_start, text, tool_use, step_finish, error. Every event carries the
/// sessionID. The final message is the text of the last step without tool calls: a step may report its text after its
/// tool calls. A tool use comes once it ended.
pub struct OpencodeReader {
    folder: String,
    texts: Vec<String>,
    /// Did the current step call a tool?
    step_used_tools: bool,
    error: Option<String>,
    session: Option<String>,
}

impl OpencodeReader {
    pub fn new(folder: &str) -> OpencodeReader {
        OpencodeReader { folder: folder.into(), texts: Vec::new(), step_used_tools: false, error: None, session: None }
    }
}

impl HarnessReader for OpencodeReader {
    fn line(&mut self, line: &str, sink: &mut dyn ReaderSink) {
        let Some(event) = parse_object(line) else { return };
        let event = Some(&event);
        let session = text(event, &["sessionID"]).or(text(event, &["part", "sessionID"]));
        if let Some(session) = session {
            if self.session.as_deref() != Some(session) {
                self.session = Some(session.to_string());
                sink.session(session);
            }
        }
        match text(event, &["type"]) {
            Some("step_start") => {
                self.texts.clear();
                self.step_used_tools = false;
            }
            Some("step_finish") => {
                if self.step_used_tools || text(event, &["part", "reason"]) == Some("tool-calls") {
                    self.texts.clear();
                }
                self.step_used_tools = false;
            }
            Some("text") => {
                if let Some(value) = text(event, &["part", "text"]).filter(|value| !value.trim().is_empty()) {
                    self.texts.push(value.to_string());
                    sink.say(value);
                }
            }
            Some("tool_use") => {
                self.texts.clear();
                self.step_used_tools = true;
                let tool = text(event, &["part", "tool"]).unwrap_or("tool");
                let status = tool_status(tool, field(event, &["part", "state", "input"]), &self.folder);
                let id = text(event, &["part", "callID"]).or(text(event, &["part", "id"])).map(str::to_string);
                let failed = text(event, &["part", "state", "status"]) == Some("error");
                let error = failed.then(|| status_line(text(event, &["part", "state", "error"]).unwrap_or("failed")));
                sink.tool(AgentEvent::PreToolUse { status: status.clone(), tool_use_id: id.clone() });
                sink.tool(AgentEvent::PostToolUse { status, tool_use_id: id, error });
            }
            Some("error") => {
                let paths: [&[&str]; 4] =
                    [&["message"], &["error", "data", "message"], &["error", "message"], &["error", "name"]];
                let found = paths.into_iter().find_map(|path| field(event, path));
                self.error = Some(match found {
                    Some(Value::String(found)) => found.clone(),
                    Some(found) => found.to_string(),
                    None => "The harness failed".into(),
                });
            }
            _ => {}
        }
    }

    fn finish(&mut self, exit_code: Option<i32>, stderr: &str) -> ReaderOutcome {
        outcome(self.texts.join("\n").trim().to_string(), self.error.clone(), exit_code, stderr)
    }
}

/// The reader of a harness, `folder` is where it runs: paths in status lines are relative to it
pub fn create_reader(harness: Harness, folder: &Path) -> Box<dyn HarnessReader> {
    let folder = folder.to_string_lossy();
    match harness {
        Harness::Claude => Box::new(ClaudeReader::new(&folder)),
        Harness::Codex => Box::new(CodexReader::new(&folder)),
        Harness::Opencode => Box::new(OpencodeReader::new(&folder)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Collected {
        tools: Vec<Value>,
        sessions: Vec<String>,
        said: Vec<String>,
    }

    impl ReaderSink for Collected {
        fn tool(&mut self, event: AgentEvent) {
            self.tools.push(event.to_json());
        }
        fn say(&mut self, text: &str) {
            self.said.push(text.into());
        }
        fn session(&mut self, id: &str) {
            self.sessions.push(id.into());
        }
    }

    /// Read the lines of a harness, the tools and sessions it told and its outcome
    fn read_in(
        harness: Harness,
        lines: &[Value],
        exit_code: Option<i32>,
        stderr: &str,
        folder: &str,
    ) -> (Collected, ReaderOutcome) {
        let mut reader = create_reader(harness, Path::new(folder));
        let mut sink = Collected::default();
        for line in lines {
            let line = match line {
                Value::String(line) => line.clone(),
                line => line.to_string(),
            };
            reader.line(&line, &mut sink);
        }
        let outcome = reader.finish(exit_code, stderr);
        (sink, outcome)
    }

    fn read(harness: Harness, lines: &[Value], exit_code: Option<i32>, stderr: &str) -> (Collected, ReaderOutcome) {
        read_in(harness, lines, exit_code, stderr, "/w/x")
    }

    fn error_of(harness: Harness, lines: &[Value], exit_code: Option<i32>, stderr: &str) -> Option<String> {
        read(harness, lines, exit_code, stderr).1.error
    }

    fn ok(message: &str) -> ReaderOutcome {
        ReaderOutcome { message: message.into(), error: None }
    }

    #[test]
    fn claude_tells_the_session_of_init_the_steps_of_the_tools_and_the_result() {
        let (sink, outcome) = read(
            Harness::Claude,
            &[
                // Hooks run before the conversation exists
                json!({"type": "system", "subtype": "hook_started", "session_id": "c-0"}),
                json!({"type": "system", "subtype": "init", "session_id": "c-1"}),
                json!({"type": "assistant", "message": {"content": [
                    {"type": "text", "text": "Looking at the schema"},
                    {"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": "dashql scripts", "description": "list"}},
                    {"type": "tool_use", "id": "toolu_2", "name": "Write", "input": {"file_path": "/w/x/input/orders.sql", "content": "select 1"}},
                ]}}),
                json!({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": "orders.sql"}]}}),
                json!({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "toolu_2", "content": [{"type": "text", "text": "Permission denied\nmore"}], "is_error": true}]}}),
                json!("not json"),
                json!({"type": "result", "subtype": "success", "is_error": false, "result": "There are 42 orders.", "session_id": "c-1"}),
            ],
            Some(0),
            "",
        );
        assert_eq!(sink.sessions, ["c-1"]);
        assert_eq!(
            sink.tools,
            [
                json!({"event": "PreToolUse", "status": "dashql scripts", "toolUseId": "toolu_1"}),
                json!({"event": "PreToolUse", "status": "Write input/orders.sql", "toolUseId": "toolu_2"}),
                json!({"event": "PostToolUse", "status": "dashql scripts", "toolUseId": "toolu_1"}),
                json!({"event": "PostToolUse", "status": "Write input/orders.sql", "toolUseId": "toolu_2", "error": "Permission denied"}),
            ]
        );
        assert_eq!(outcome, ok("There are 42 orders."));
        assert_eq!(sink.said, ["Looking at the schema"]);
    }

    #[test]
    fn claude_tells_why_a_run_failed() {
        let max_turns = json!({"type": "result", "subtype": "error_max_turns", "is_error": true});
        assert_eq!(
            error_of(Harness::Claude, &[max_turns], Some(1), "").as_deref(),
            Some("The run ended with error_max_turns")
        );
        // A session that cannot be resumed fails before init, stderr says why
        let (sink, outcome) = read(
            Harness::Claude,
            &[json!({"type": "result", "subtype": "error_during_execution", "is_error": true, "session_id": "c-0"})],
            Some(1),
            "No conversation found with session ID: c-0\n",
        );
        assert!(sink.sessions.is_empty());
        assert_eq!(outcome.error.as_deref(), Some("No conversation found with session ID: c-0"));
        let overloaded =
            json!({"type": "result", "subtype": "success", "is_error": true, "result": "API Error: 529 overloaded"});
        assert_eq!(error_of(Harness::Claude, &[overloaded], Some(1), "").as_deref(), Some("API Error: 529 overloaded"));
        assert_eq!(
            error_of(Harness::Claude, &[], Some(2), "error: unknown option '--bad'\n").as_deref(),
            Some("The harness exited with code 2: error: unknown option '--bad'")
        );
        assert_eq!(error_of(Harness::Claude, &[], None, "").as_deref(), Some("The harness was killed"));
    }

    #[test]
    fn codex_tells_the_thread_the_commands_the_changes_of_files_and_the_last_message() {
        let (sink, outcome) = read(
            Harness::Codex,
            &[
                json!({"type": "thread.started", "thread_id": "t-1"}),
                json!({"type": "turn.started"}),
                json!({"type": "item.started", "item": {"id": "item_0", "type": "command_execution", "command": "bash -lc 'dashql catalog'", "status": "in_progress"}}),
                json!({"type": "item.completed", "item": {"id": "item_0", "type": "command_execution", "command": "bash -lc 'dashql catalog'", "aggregated_output": "", "exit_code": 0, "status": "completed"}}),
                json!({"type": "item.started", "item": {"id": "item_1", "type": "command_execution", "command": "/bin/bash -lc \"dashql run orders\"", "status": "in_progress"}}),
                json!({"type": "item.completed", "item": {"id": "item_1", "type": "command_execution", "command": "/bin/bash -lc \"dashql run orders\"", "exit_code": 1, "status": "failed"}}),
                json!({"type": "item.completed", "item": {"id": "item_2", "type": "file_change", "changes": [{"path": "/w/x/notes.md", "kind": "add"}], "status": "completed"}}),
                json!({"type": "item.completed", "item": {"id": "item_3", "type": "reasoning", "text": "thinking"}}),
                json!({"type": "item.completed", "item": {"id": "item_4", "type": "agent_message", "text": "Wrote orders.\nIt counts them."}}),
                json!({"type": "turn.completed", "usage": {}}),
            ],
            Some(0),
            "",
        );
        assert_eq!(sink.sessions, ["t-1"]);
        assert_eq!(
            sink.tools,
            [
                json!({"event": "PreToolUse", "status": "dashql catalog", "toolUseId": "item_0"}),
                json!({"event": "PostToolUse", "status": "dashql catalog", "toolUseId": "item_0"}),
                json!({"event": "PreToolUse", "status": "dashql run orders", "toolUseId": "item_1"}),
                json!({"event": "PostToolUse", "status": "dashql run orders", "toolUseId": "item_1", "error": "exit code 1"}),
                json!({"event": "PreToolUse", "status": "Edit notes.md", "toolUseId": "item_2"}),
                json!({"event": "PostToolUse", "status": "Edit notes.md", "toolUseId": "item_2"}),
            ]
        );
        assert_eq!(outcome, ok("Wrote orders.\nIt counts them."));
        assert_eq!(sink.said, ["Wrote orders.\nIt counts them."]);
    }

    #[test]
    fn codex_tells_why_a_turn_failed_also_from_the_json_body_of_a_failed_api_call() {
        let limited = json!({"type": "turn.failed", "error": {"message": "rate limited"}});
        assert_eq!(error_of(Harness::Codex, &[limited], Some(1), "").as_deref(), Some("rate limited"));
        let api = json!({"type": "error", "status": 400, "error": {"type": "invalid_request_error", "message": "The model is not supported"}})
            .to_string();
        let failed = json!({"type": "turn.failed", "error": {"message": api}});
        assert_eq!(error_of(Harness::Codex, &[failed], Some(1), "").as_deref(), Some("The model is not supported"));
        let error = json!({"type": "error", "message": api});
        assert_eq!(error_of(Harness::Codex, &[error], Some(1), "").as_deref(), Some("The model is not supported"));
        assert_eq!(
            error_of(Harness::Codex, &[], Some(2), "error: unexpected argument\n").as_deref(),
            Some("The harness exited with code 2: error: unexpected argument")
        );
        // An error that Codex recovered from ends no turn
        let recovered = [json!({"type": "error", "message": "Reconnecting... 1/5"}), json!({"type": "turn.completed"})];
        assert_eq!(error_of(Harness::Codex, &recovered, Some(0), ""), None);
    }

    #[test]
    fn opencode_tells_the_session_the_tools_and_the_text_of_the_last_step_without_tools() {
        let session = "ses_494719016ffe85dkDMj0FPRbHK";
        let event = |kind: &str, part: Value| json!({"type": kind, "sessionID": session, "part": part});
        let (sink, outcome) = read(
            Harness::Opencode,
            &[
                event("step_start", json!({"type": "step-start"})),
                event("text", json!({"type": "text", "text": "Looking at the schema"})),
                event(
                    "tool_use",
                    json!({"type": "tool", "tool": "bash", "callID": "call_1", "state": {"status": "completed", "input": {"command": "dashql catalog"}}}),
                ),
                event(
                    "tool_use",
                    json!({"type": "tool", "tool": "bash", "callID": "call_2", "state": {"status": "error", "input": {"command": "rm -rf /"}, "error": "denied by the rules"}}),
                ),
                event("text", json!({"type": "text", "text": "Let me look."})),
                event("step_finish", json!({"type": "step-finish", "reason": "tool-calls"})),
                event("step_start", json!({"type": "step-start"})),
                event("text", json!({"type": "text", "text": "There are 42 orders."})),
                event("step_finish", json!({"type": "step-finish", "reason": "stop"})),
            ],
            Some(0),
            "",
        );
        assert_eq!(sink.sessions, [session]);
        assert_eq!(
            sink.tools,
            [
                json!({"event": "PreToolUse", "status": "dashql catalog", "toolUseId": "call_1"}),
                json!({"event": "PostToolUse", "status": "dashql catalog", "toolUseId": "call_1"}),
                json!({"event": "PreToolUse", "status": "rm -rf /", "toolUseId": "call_2"}),
                json!({"event": "PostToolUse", "status": "rm -rf /", "toolUseId": "call_2", "error": "denied by the rules"}),
            ]
        );
        assert_eq!(outcome, ok("There are 42 orders."));
        assert_eq!(sink.said, ["Looking at the schema", "Let me look.", "There are 42 orders."]);
    }

    #[test]
    fn opencode_tells_the_error_of_a_run() {
        let error = json!({"type": "error", "sessionID": "ses_1", "error": {"name": "APIError", "data": {"message": "Rate limit exceeded"}}});
        assert_eq!(error_of(Harness::Opencode, &[error], Some(1), "").as_deref(), Some("Rate limit exceeded"));
    }

    #[test]
    fn status_lines_are_the_first_line_cut_with_paths_relative_to_the_folder() {
        assert_eq!(status_line("  first\nsecond"), "first");
        assert_eq!(status_line(&"x".repeat(200)).chars().count(), 160);
        let status = |tool: &str, input: Value| tool_status(tool, Some(&input), "/w/x");
        assert_eq!(status("Bash", json!({"command": "cd /w/x && dashql run orders"})), "dashql run orders");
        assert_eq!(status("Grep", json!({"pattern": "orders", "path": "/w/x"})), "Grep orders");
        assert_eq!(status("Edit", json!({"file_path": "/w/x/input/a.sql"})), "Edit input/a.sql");
        assert_eq!(
            status("apply_patch", json!({"command": "*** Begin Patch\n*** Add File: /w/x/a.sql\n*** End Patch"})),
            "apply_patch a.sql"
        );
        assert_eq!(status("TodoWrite", json!({"todos": []})), "TodoWrite");
        assert_eq!(error_message("plain"), "plain");
    }

    #[test]
    fn the_steps_that_the_page_tells_itself_are_the_dashql_commands_and_the_texts_of_scripts_in_input() {
        assert!(is_plumbing_step("dashql scripts"));
        assert!(is_plumbing_step("dashql script edit orders <<'EOF'"));
        assert!(is_plumbing_step("dashql"));
        assert!(is_plumbing_step("Write input/orders.sql"));
        assert!(is_plumbing_step("Edit input/orders.sql"));
        assert!(!is_plumbing_step("dashqlx run"));
        assert!(!is_plumbing_step("ls input/"));
        assert!(!is_plumbing_step("Write notes.md"));
        assert!(!is_plumbing_step("for s in a b; do dashql run $s; done"));
    }

    #[test]
    fn the_events_for_the_page() {
        let stop = AgentEvent::Stop { message: Some("done".into()), error: None, interrupted: false };
        assert_eq!(stop.to_json(), json!({"event": "Stop", "message": "done", "error": null}));
        let stopped = AgentEvent::Stop { message: None, error: None, interrupted: true };
        assert_eq!(stopped.to_json(), json!({"event": "Stop", "message": null, "error": null, "interrupted": true}));
        assert_eq!(AgentEvent::Say { text: "hi".into() }.to_json(), json!({"event": "Say", "text": "hi"}));
        let pre = AgentEvent::PreToolUse { status: "ls".into(), tool_use_id: None };
        assert_eq!(pre.to_json(), json!({"event": "PreToolUse", "status": "ls", "toolUseId": null}));
        assert_eq!(Harness::parse("codex"), Some(Harness::Codex));
        assert_eq!(Harness::parse("gemini"), None);
        assert_eq!(Harness::Opencode.program(), "opencode");
    }

    #[test]
    fn shells_are_unwrapped() {
        assert_eq!(unwrap_shell("bash -lc 'echo '\\''a'\\'''"), "echo 'a'");
        assert_eq!(unwrap_shell("zsh -c \"echo \\\"a\\\" \\$HOME\""), "echo \"a\" $HOME");
        assert_eq!(unwrap_shell("bash -lc 'a\""), "bash -lc 'a\"");
        assert_eq!(short_paths("cd '/w/x/' && ls /w/x/a", "/w/x"), "ls a");
        assert_eq!(short_paths("ls /w/x/a", "/"), "ls /w/x/a");
    }
}
