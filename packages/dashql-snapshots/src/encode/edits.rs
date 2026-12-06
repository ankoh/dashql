//! The edit snapshots (tests/snapshots/edits/*.yaml): a script edited step by step in an editor session.
//!
//! A case names a catalog script, the initial text of the editor and the steps the user takes. Every step is one
//! or more editor events that `ScriptSession::apply` takes like those of the editor: the changes in pre-change offsets,
//! the selection after them, `analyze` set. After every event the session publishes its declarations into the session
//! layer of the catalog, like the workbook does after an edit. A step records the text and what the editor shows of
//! the analysis, encoded with the parser, analyzer and completion encoders.
//!
//! The run of a case also checks that the session after the last step equals a session that opened the final text in
//! one event: the same parse, analysis, completion at the cursor and editor projection. A case whose sessions differ
//! names the difference in `known-divergence`, then the check must fail.

use super::analyzer::encode_script as encode_analyzed_script;
use super::completion::encode_completion;
use super::parser::encode_script as encode_parsed_script;
use super::{encode_location_text, Map};
use crate::ryml::{ContainerStyle, Node};
use crate::{publish_catalog_script, trim_input};
use dashql_buffers::editor::{
    EditorCursorSemanticKind, EditorEventAction, EditorEventIntent, EditorEventOrigin, EditorEventT, EditorOffsetUnit,
    EditorSelectionT, EditorSemanticReferenceKind, EditorTextChangeT, EditorUpdateStatus, EditorUpdateT,
};
use dashql_buffers::formatting::KeywordCase;
use dashql_core::catalog::{Catalog, CatalogLayer};
use dashql_core::script::Script;
use dashql_core::script_session::ScriptSession;
use dashql_parser::parser::parse;
use dashql_parser::scanner::scan;
use std::collections::HashMap;
use std::sync::Arc;
use yaml_rust2::Yaml;

/// A position in the text before a step
#[derive(Clone, Debug)]
pub enum Position {
    /// The cursor, where the last step left it
    Cursor,
    Start,
    End,
    /// After the only occurrence of a text
    After(String),
    /// Before the only occurrence of a text
    Before(String),
}

/// What a step does
#[derive(Clone, Debug)]
pub enum Action {
    /// Insert a text in one event, like a paste
    Insert { text: String, at: Position },
    /// Type a text, one event per character
    Type { text: String, at: Position },
    /// Delete the only occurrence of a text, or every one
    Delete { text: String, all: bool },
    /// Replace the only occurrence of a text, or every one in one event
    Replace { text: String, with: String, all: bool },
    /// Move the cursor
    Cursor(Position),
}

/// A step of a case
#[derive(Clone, Debug)]
pub struct Step {
    pub action: Action,
    /// Complete at the cursor after the step, with this limit
    pub complete: Option<usize>,
}

/// An edit snapshot case
#[derive(Clone, Debug)]
pub struct Fixture {
    /// The catalog script, published into the connection layer
    pub catalog: Option<String>,
    /// The initial text
    pub input: String,
    pub steps: Vec<Step>,
    /// Why the session after the steps differs from a session of the final text
    pub known_divergence: Option<String>,
}

/// A string of a step
fn string(step: &Yaml, key: &str) -> Result<String, String> {
    step[key].as_str().map(str::to_string).ok_or_else(|| format!("`{key}` is not a string"))
}

fn position(node: &Yaml) -> Result<Position, String> {
    match node {
        Yaml::BadValue => Ok(Position::Cursor),
        Yaml::String(s) if s == "start" => Ok(Position::Start),
        Yaml::String(s) if s == "end" => Ok(Position::End),
        Yaml::Hash(_) if node["after"].as_str().is_some() => Ok(Position::After(string(node, "after")?)),
        Yaml::Hash(_) if node["before"].as_str().is_some() => Ok(Position::Before(string(node, "before")?)),
        _ => Err(format!("invalid position {node:?}, expected start, end, {{after: text}} or {{before: text}}")),
    }
}

impl Step {
    fn from_yaml(step: &Yaml) -> Result<Self, String> {
        let all = step["all"].as_bool().unwrap_or(false);
        let action = if !step["insert"].is_badvalue() {
            Action::Insert { text: string(step, "insert")?, at: position(&step["at"])? }
        } else if !step["type"].is_badvalue() {
            Action::Type { text: string(step, "type")?, at: position(&step["at"])? }
        } else if !step["delete"].is_badvalue() {
            Action::Delete { text: string(step, "delete")?, all }
        } else if !step["replace"].is_badvalue() {
            Action::Replace { text: string(step, "replace")?, with: string(step, "with")?, all }
        } else if !step["cursor"].is_badvalue() {
            Action::Cursor(position(&step["cursor"])?)
        } else {
            return Err("a step needs one of insert, type, delete, replace or cursor".into());
        };
        let complete = match &step["complete"] {
            Yaml::BadValue => None,
            limit => Some(limit.as_i64().ok_or("`complete` is not a limit")? as usize),
        };
        Ok(Self { action, complete })
    }
}

impl Fixture {
    pub fn from_yaml(case: &Yaml) -> Result<Self, String> {
        let steps = match &case["steps"] {
            Yaml::BadValue => Vec::new(),
            steps => {
                steps.as_vec().ok_or("`steps` is not a list")?.iter().map(Step::from_yaml).collect::<Result<_, _>>()?
            }
        };
        Ok(Self {
            catalog: case["catalog"].as_str().map(trim_input),
            input: case["input"].as_str().map(trim_input).unwrap_or_default(),
            steps,
            known_divergence: case["known-divergence"].as_str().map(str::to_string),
        })
    }
}

/// The offset of the only occurrence of a text
fn find_unique(text: &str, needle: &str) -> Result<usize, String> {
    let mut found = text.match_indices(needle).map(|(i, _)| i);
    match (found.next(), found.next()) {
        (Some(offset), None) => Ok(offset),
        (None, _) => Err(format!("{needle:?} is not in the text")),
        (Some(_), Some(_)) => Err(format!("{needle:?} occurs more than once in the text")),
    }
}

/// The offsets of a text, the only one or all
fn find(text: &str, needle: &str, all: bool) -> Result<Vec<usize>, String> {
    if !all {
        return Ok(vec![find_unique(text, needle)?]);
    }
    let found: Vec<usize> = text.match_indices(needle).map(|(i, _)| i).collect();
    if found.is_empty() {
        return Err(format!("{needle:?} is not in the text"));
    }
    Ok(found)
}

fn resolve(text: &str, cursor: usize, position: &Position) -> Result<usize, String> {
    match position {
        Position::Cursor => Ok(cursor),
        Position::Start => Ok(0),
        Position::End => Ok(text.len()),
        Position::After(anchor) => Ok(find_unique(text, anchor)? + anchor.len()),
        Position::Before(anchor) => find_unique(text, anchor),
    }
}

fn change(from: usize, to: usize, insert: &str) -> EditorTextChangeT {
    let mut change = EditorTextChangeT::default();
    change.from = from as u64;
    change.to = to as u64;
    change.insert = Some(insert.to_string());
    change
}

/// A session with its catalog, held like the workbook holds them
struct Editor {
    catalog: Catalog,
    session: ScriptSession,
}

impl Editor {
    /// A session on a catalog that holds the catalog script in the connection layer
    fn new(catalog_input: Option<&str>) -> Result<Self, String> {
        let mut catalog = Catalog::new();
        if let Some(input) = catalog_input {
            let entry_id = catalog.allocate_entry_id();
            let parsed = Arc::new(parse(Arc::new(scan(input, 0, entry_id))));
            let analyzed = dashql_core::analyzer::analyze(parsed, &catalog).map_err(|e| e.message)?;
            publish_catalog_script(&mut catalog, analyzed, false)?;
        }
        let session = ScriptSession::new(&catalog, EditorOffsetUnit::UTF8_BYTES).map_err(|e| e.message)?;
        Ok(Self { catalog, session })
    }

    /// Apply the changes of one editor event with the cursor after them, then publish like the workbook
    fn apply(
        &mut self,
        changes: Vec<EditorTextChangeT>,
        cursor: usize,
        action: EditorEventAction,
    ) -> Result<(), String> {
        let mut selection = EditorSelectionT::default();
        selection.anchor = cursor as u64;
        selection.head = cursor as u64;
        let mut event = EditorEventT::default();
        event.expected_text_version = self.session.text_version();
        event.changes = Some(changes);
        event.primary_selection = Some(Box::new(selection));
        event.origin = EditorEventOrigin::USER;
        event.intent = EditorEventIntent::EDIT;
        event.action = action;
        event.analyze = true;
        let update = self.session.apply(&self.catalog, &event);
        self.publish(&update)
    }

    fn move_cursor(&mut self, offset: usize) -> Result<(), String> {
        let update = self.session.set_primary_cursor(&self.catalog, self.session.text_version(), offset as u64);
        self.publish(&update)
    }

    fn publish(&mut self, update: &EditorUpdateT) -> Result<(), String> {
        if update.status != EditorUpdateStatus::OK || !update.analysis_available {
            return Err(format!(
                "the editor event failed with {:?}: {}",
                update.status,
                update.status_message.as_deref().unwrap_or("no analysis")
            ));
        }
        self.session.load_into_catalog(&mut self.catalog, CatalogLayer::SESSION).map_err(|e| e.message)
    }

    /// Take a step
    fn step(&mut self, action: &Action) -> Result<(), String> {
        let text = self.session.text();
        let cursor = self.session.primary_selection().map_or(text.len(), |s| s.head as usize);
        match action {
            Action::Insert { text: insert, at } => {
                let at = resolve(&text, cursor, at)?;
                self.apply(vec![change(at, at, insert)], at + insert.len(), EditorEventAction::PASTE)
            }
            Action::Type { text: typed, at } => {
                let mut at = resolve(&text, cursor, at)?;
                for c in typed.chars() {
                    let mut buffer = [0; 4];
                    let c = c.encode_utf8(&mut buffer);
                    self.apply(vec![change(at, at, c)], at + c.len(), EditorEventAction::TYPE)?;
                    at += c.len();
                }
                Ok(())
            }
            Action::Delete { text: deleted, all } => {
                let found = find(&text, deleted, *all)?;
                // The cursor ends where the last deletion was, in the text after the event
                let cursor = found.last().unwrap() - (found.len() - 1) * deleted.len();
                let changes = found.iter().map(|&at| change(at, at + deleted.len(), "")).collect();
                self.apply(changes, cursor, EditorEventAction::DELETE)
            }
            Action::Replace { text: replaced, with, all } => {
                let found = find(&text, replaced, *all)?;
                // The cursor ends after the last replacement, in the text after the event
                let shift = (found.len() - 1) as isize * (with.len() as isize - replaced.len() as isize);
                let cursor = (*found.last().unwrap() as isize + shift) as usize + with.len();
                let changes = found.iter().map(|&at| change(at, at + replaced.len(), with)).collect();
                self.apply(changes, cursor, EditorEventAction::APPLY)
            }
            Action::Cursor(at) => {
                let at = resolve(&text, cursor, at)?;
                self.move_cursor(at)
            }
        }
    }

    /// Complete at the cursor of the session, like the editor asks for it
    fn complete(&self, limit: usize) -> Result<Node, String> {
        let script = self.session.script();
        let cursor = script.cursor(&self.catalog).ok_or("no cursor to complete at")?;
        let completion = Script::complete_at_cursor(&cursor, limit).map_err(|e| e.message)?;
        // The packed completion that the editor reads lists the same candidates
        let packed = self.session.complete(&self.catalog, limit, KeywordCase::LOWER).map_err(|e| e.message)?;
        let packed: Vec<&str> =
            packed.candidates.iter().flatten().map(|c| c.completion_text.as_deref().unwrap_or("")).collect();
        let unpacked: Vec<&str> = completion.top_candidates.iter().map(|c| &*c.completion_text).collect();
        if packed != unpacked {
            return Err(format!("the session completes {packed:?}, the cursor of its script {unpacked:?}"));
        }
        let mut out = Map::new();
        out.int("limit", limit as i64);
        match completion.target_symbol {
            None => {
                out.int("no-target", 1);
            }
            Some(target) => {
                let loc = target.symbol.location;
                encode_location_text(&mut out, &script.to_text(), loc.offset, loc.length, "text");
            }
        }
        if completion.target_symbol.is_some() || !completion.top_candidates.is_empty() {
            encode_completion(&mut out, &completion);
        }
        Ok(out.into_node())
    }

    /// Everything that the session shows after a step, for the comparison with a session of the final text
    fn full_state(&self) -> Result<Yaml, String> {
        let (_, parsed, analyzed) = self.session.script().current_analysis().ok_or("the analysis is not current")?;
        let mut out = Map::new();
        out.insert("text", Node::dquo(self.session.text()));
        out.insert("parsed", encode_parsed_script(parsed, &parsed.scanned.text));
        out.insert("analyzed", encode_analyzed_script(analyzed, Some(&self.catalog)));
        if self.session.script().cursor_offset().is_some() {
            out.insert("completion", self.complete(100)?);
        }
        let mut ids = OwnIds::new(self.session.catalog_entry_id());
        Ok(ids.renumber_yaml(out.into_yaml()))
    }

    /// The projection of the analysis that the editor reads, without the versions and statistics that differ between
    /// sessions of the same text, the ids of the own objects renumbered
    fn projection(&mut self) -> String {
        let mut update = self.session.analyze(&self.catalog);
        update.text_version = 0;
        update.state_revision = 0;
        update.catalog_revision = 0;
        update.analysis_updated = false;
        update.processing_statistics = None;
        let mut ids = OwnIds::new(self.session.catalog_entry_id());
        for span in update.semantic_spans.iter_mut().flatten() {
            let column = (span.kind == EditorSemanticReferenceKind::COLUMN).then_some(&mut span.catalog_column_id);
            ids.renumber(&mut span.catalog_table_id, column);
        }
        if let Some(context) = update.primary_cursor_context.as_deref_mut() {
            let column =
                (context.kind == EditorCursorSemanticKind::COLUMN_REFERENCE).then_some(&mut context.catalog_column_id);
            ids.renumber(&mut context.catalog_table_id, column);
        }
        format!("{update:#?}")
    }
}

/// The ids of the tables and columns that a script declares, renumbered in the order they appear.
///
/// The catalog reserves the id of a declared table by its name and never reuses it (`IdReservations`), so a table
/// renamed in a session gets a new id that a session of the final text doesn't skip. The comparison of the two
/// renumbers them.
struct OwnIds {
    /// The catalog entry of the script
    entry: u32,
    /// The renumbered tables
    tables: HashMap<u32, u32>,
    /// The renumbered columns of the tables
    columns: HashMap<(u32, u32), u32>,
}

impl OwnIds {
    fn new(entry: u32) -> Self {
        Self { entry, tables: HashMap::new(), columns: HashMap::new() }
    }

    fn table(&mut self, table: u32) -> u32 {
        let next = self.tables.len() as u32;
        *self.tables.entry(table).or_insert(next)
    }

    fn column(&mut self, table: u32, column: u32) -> u32 {
        let next = self.columns.keys().filter(|(t, _)| *t == table).count() as u32;
        *self.columns.entry((table, column)).or_insert(next)
    }

    /// Renumber a packed table id of the script and the id of one of its columns
    fn renumber(&mut self, table_id: &mut u64, column_id: Option<&mut u32>) {
        if (*table_id >> 32) as u32 != self.entry {
            return;
        }
        let table = *table_id as u32;
        if let Some(column_id) = column_id {
            *column_id = self.column(table, *column_id);
        }
        *table_id = ((self.entry as u64) << 32) | self.table(table) as u64;
    }

    /// Renumber the ids `<db>.<schema>.<entry>:<table>[.<column>]` in the strings of a YAML tree
    fn renumber_yaml(&mut self, yaml: Yaml) -> Yaml {
        match yaml {
            Yaml::String(s) => Yaml::String(self.renumber_text(&s)),
            Yaml::Array(items) => Yaml::Array(items.into_iter().map(|item| self.renumber_yaml(item)).collect()),
            Yaml::Hash(hash) => Yaml::Hash(hash.into_iter().map(|(k, v)| (k, self.renumber_yaml(v))).collect()),
            other => other,
        }
    }

    fn renumber_text(&mut self, text: &str) -> String {
        let marker = format!(".{}:", self.entry);
        let Some(at) = text.find(&marker) else { return text.to_string() };
        let rest = &text[at + marker.len()..];
        let digits = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
        let table_len = digits(rest);
        let Ok(table) = rest[..table_len].parse::<u32>() else { return text.to_string() };
        let mut out = format!("{}{marker}{}", &text[..at], self.table(table));
        let mut rest = &rest[table_len..];
        if let Some(after_dot) = rest.strip_prefix('.') {
            let column_len = digits(after_dot);
            if let Ok(column) = after_dot[..column_len].parse::<u32>() {
                out.push_str(&format!(".{}", self.column(table, column)));
                rest = &after_dot[column_len..];
            }
        }
        out.push_str(rest);
        out
    }
}

/// The text of a step: a block literal, quoted if a line ends with whitespace that a block would lose
fn text_node(text: &str) -> Node {
    if text.contains('\r') || text.lines().any(|line| line.ends_with([' ', '\t'])) || !text.contains('\n') {
        Node::auto(text)
    } else {
        Node::literal(text)
    }
}

/// The analyzer keys that a step shows
const ANALYZER_KEYS: [&str; 11] = [
    "tables",
    "errors",
    "table-refs",
    "expressions",
    "parameters",
    "param-values",
    "visualizations",
    "board",
    "caption",
    "flow",
    "manual",
];

/// A mapping on one line
fn flow(node: &Node) -> Node {
    match node {
        Node::Map(entries, _) => Node::Map(entries.clone(), ContainerStyle::Flow),
        other => other.clone(),
    }
}

/// A list on one line per item
fn flow_items(node: &Node) -> Node {
    Node::seq(node.children().into_iter().map(flow).collect())
}

/// The state after a step: the text, the statements, the errors and resolved names, the completion at the cursor
fn encode_state(editor: &Editor, complete: Option<usize>) -> Result<Node, String> {
    let (_, parsed, analyzed) = editor.session.script().current_analysis().ok_or("the analysis is not current")?;
    let text = &parsed.scanned.text;
    let mut out = Map::new();
    out.insert("text", text_node(text));

    // The statements by their type and text, and the errors of the scanner and parser
    let parsed = encode_parsed_script(parsed, text);
    let statements: Vec<Node> = parsed
        .get("statements")
        .map(Node::children)
        .unwrap_or_default()
        .into_iter()
        .map(|statement| {
            let mut s = Map::new();
            if let Some(kind) = statement.get("type") {
                s.insert("type", kind.clone());
            }
            if let Some(text) = statement.get("description").and_then(|d| d.get("text")) {
                s.insert("text", text.clone());
            }
            s.into_flow_node()
        })
        .collect();
    if !statements.is_empty() {
        out.insert("statements", Node::seq(statements));
    }
    for key in ["scanner-errors", "parser-errors"] {
        if let Some(errors) = parsed.get(key).filter(|e| !e.children().is_empty()) {
            out.insert(key, flow_items(errors));
        }
    }

    // The analysis, the column refs of the expressions
    let analyzed = encode_analyzed_script(analyzed, None);
    for key in ANALYZER_KEYS {
        let Some(value) = analyzed.get(key) else { continue };
        let value = match key {
            "expressions" => Node::seq(
                value
                    .children()
                    .into_iter()
                    .filter(|e| e.get("type").and_then(Node::val).is_some_and(|t| t.starts_with("colref")))
                    .cloned()
                    .collect(),
            ),
            _ => value.clone(),
        };
        if matches!(&value, Node::Seq(items, _) if items.is_empty()) {
            continue;
        }
        out.insert(if key == "expressions" { "column-refs" } else { key }, value);
    }
    // The completion with the values of its entries, the completion snapshots show the entries in full
    if let Some(limit) = complete {
        let mut completion = editor.complete(limit)?;
        if let Some(entries) = completion.get_mut("entries") {
            let values = entries.children().into_iter().filter_map(|entry| entry.get("value").cloned()).collect();
            *entries = Node::flow_seq(values);
        }
        out.insert("completions", completion);
    }
    Ok(out.into_node())
}

/// The first lines where two texts differ, with some context
fn line_diff(expected: &str, actual: &str) -> String {
    let (e, a): (Vec<&str>, Vec<&str>) = (expected.lines().collect(), actual.lines().collect());
    let first = e.iter().zip(&a).position(|(e, a)| e != a).unwrap_or(e.len().min(a.len()));
    let window =
        |lines: &[&str]| lines[first.saturating_sub(3).min(lines.len())..(first + 4).min(lines.len())].join("\n");
    format!("at line {}\n  fresh:\n{}\n  incremental:\n{}", first + 1, window(&e), window(&a))
}

/// Does the session after the steps equal a session that opened the final text in one event?
fn check_fresh(fixture: &Fixture, incremental: &mut Editor) -> Result<(), String> {
    let mut fresh = Editor::new(fixture.catalog.as_deref())?;
    let text = incremental.session.text();
    let cursor = incremental.session.primary_selection().map_or(text.len(), |s| s.head as usize);
    fresh.apply(vec![change(0, 0, &text)], cursor, EditorEventAction::APPLY)?;
    crate::compare(&fresh.full_state()?, &incremental.full_state()?)?;
    let (expected, actual) = (fresh.projection(), incremental.projection());
    if expected != actual {
        return Err(format!("the editor update differs {}", line_diff(&expected, &actual)));
    }
    Ok(())
}

/// The states of a case: the one of the initial text and one per step
pub struct EditsOutcome {
    pub initial: Node,
    pub steps: Vec<Node>,
}

/// Run the steps of a case, encode the state after each, and check the final state against a session of the final text
pub fn encode_edits_fixture(fixture: &Fixture) -> Result<EditsOutcome, String> {
    let mut editor = Editor::new(fixture.catalog.as_deref())?;
    editor.apply(vec![change(0, 0, &fixture.input)], fixture.input.len(), EditorEventAction::APPLY)?;
    let initial = encode_state(&editor, None)?;
    let mut steps = Vec::with_capacity(fixture.steps.len());
    for (i, step) in fixture.steps.iter().enumerate() {
        editor.step(&step.action).map_err(|e| format!("step {}: {e}", i + 1))?;
        steps.push(encode_state(&editor, step.complete).map_err(|e| format!("step {}: {e}", i + 1))?);
    }
    match (check_fresh(fixture, &mut editor), &fixture.known_divergence) {
        (Ok(()), None) | (Err(_), Some(_)) => Ok(EditsOutcome { initial, steps }),
        (Err(e), None) => Err(format!("the session after the steps differs from a session of the final text: {e}")),
        (Ok(()), Some(_)) => Err("the known divergence is gone, remove `known-divergence`".into()),
    }
}

/// Compare an edit snapshot case with the states of its steps
pub fn compare_case(case: &Yaml) -> Result<(), String> {
    let outcome = encode_edits_fixture(&Fixture::from_yaml(case)?)?;
    crate::compare(&case["expected"], &outcome.initial.to_yaml()).map_err(|e| format!("initial text: {e}"))?;
    let steps = case["steps"].as_vec().map(Vec::as_slice).unwrap_or_default();
    for (i, (step, state)) in steps.iter().zip(&outcome.steps).enumerate() {
        crate::compare(&step["expected"], &state.to_yaml()).map_err(|e| format!("step {}: {e}", i + 1))?;
    }
    Ok(())
}
