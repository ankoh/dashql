//! Regenerates the snapshot files `tests/snapshots/**/<name>.yaml` from their templates `<name>.tpl.yaml`.
//!
//! `snapshotter --source_dir=<repository> [--filter=<category>]`, categories: parser, analyzer, planner,
//! dataflow, completion, formatter, hyper_profile, profile_progress, trino_profile, visualize, diff, edits,
//! storage_migration, backend_sql. An empty filter updates all of them.
//!
//! The output keeps the format of the checked-in snapshot files (the emitter style of rapidyaml):
//! - parser, formatter, diff, hyper_profile, profile_progress and trino_profile build new files from the inputs of the
//!   templates,
//! - analyzer, completion, planner, dataflow, visualize, storage_migration and backend_sql write the templates back
//!   with the results appended, edits with the state of the initial text after its input and the state after each
//!   step in the step,
//! - comments of the templates are dropped,
//! - a blank line separates the cases and no line ends with a space.

use dashql_buffers::formatting::{FormattingConfigT, FormattingMode};
use dashql_core::analyzer::{analyze, AnalyzedScript};
use dashql_core::capabilities::Capabilities;
use dashql_core::catalog::Catalog;
use dashql_core::completion::Completion;
use dashql_core::cursor::{ScriptCursor, ScriptView};
use dashql_core::formatter::{
    formatting_mode_to_string, Formatter, FORMATTING_DEFAULT_INDENTATION_WIDTH, FORMATTING_DEFAULT_MAX_WIDTH,
};
use dashql_core::script_diff::ScriptDiff;
use dashql_parser::parser::{parse, ParsedScript};
use dashql_parser::scanner::{scan, ScannedScript};
use dashql_snapshots::encode::completion::encode_completion;
use dashql_snapshots::encode::query_profile::{
    encode_hyper_profile, encode_profile_progress, encode_trino_profile, encode_trino_statement_progress,
};
use dashql_snapshots::encode::visualize::{encode_visualize_case, suggest_snapshot, VISUALIZE_KEYS};
use dashql_snapshots::encode::{
    analyzer, backend_sql, dataflow, diff, edits, encode_location_text, parser, planner, storage_migration, Map,
};
use dashql_snapshots::formatter::{parse_formatting_dialect, parse_formatting_mode};
use dashql_snapshots::ryml::{self, Node};
use dashql_snapshots::trim_input;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

/// The errors of the run, a run with errors fails
static ERRORS: AtomicUsize = AtomicUsize::new(0);

/// Print an error of the run and count it
fn error(message: impl std::fmt::Display) {
    println!("  ERROR {message}");
    ERRORS.fetch_add(1, Ordering::Relaxed);
}

/// The template files of a directory, sorted
fn templates(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = match fs::read_dir(dir) {
        Ok(entries) => entries.filter_map(|e| e.ok().map(|e| e.path())).collect(),
        Err(e) => {
            error(format!("cannot list {}: {e}", dir.display()));
            return Vec::new();
        }
    };
    files.retain(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(".tpl.yaml")));
    files.sort();
    files
}

/// Read and parse a template, `None` if it lacks the snapshots key
fn read_template(path: &Path, key: &str) -> Option<Node> {
    let file_name = path.file_name().unwrap().to_string_lossy();
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(_) => {
            error(format!("[{file_name}] failed to read file"));
            return None;
        }
    };
    let root = match ryml::parse(&text) {
        Ok(Some(root)) => root,
        Ok(None) => Node::map(),
        Err(e) => {
            error(format!("[{file_name}] {e}"));
            return None;
        }
    };
    if !root.has(key) {
        error(format!("[{file_name}] no {key} key"));
        return None;
    }
    Some(root)
}

/// The output file of a template: `name.tpl.yaml` -> `name.yaml`
fn output_path(template: &Path) -> PathBuf {
    let name = template.file_name().unwrap().to_string_lossy();
    template.with_file_name(format!("{}.yaml", name.trim_end_matches(".tpl.yaml")))
}

/// Emit the first entry of the root mapping, post-process and write the file
fn write_first_entry(path: &Path, root: &Node) {
    let Some((key, value)) = root.entries().first() else { return };
    write_snapshot(path, ryml::emit_entry(key, value));
}

fn write_snapshot(path: &Path, mut text: String) {
    ryml::inject_blank_lines(&mut text);
    if let Err(e) = fs::write(path, text) {
        error(format!("cannot write {}: {e}", path.display()));
    }
}

/// A new snapshot file with a single key holding a sequence
fn snapshot_root(key: &str, cases: Vec<Node>) -> Node {
    let mut root = Node::map();
    root.push(key, Node::seq(cases));
    root
}

/// The text of a scalar child, empty if missing or null (`node["key"].val()`)
fn text<'a>(node: &'a Node, key: &str) -> &'a str {
    node.get(key).and_then(Node::val).unwrap_or("")
}

/// Is a flag set (`true` or `1`)?
fn is_true(node: &Node, key: &str) -> bool {
    matches!(node.get(key).and_then(Node::val), Some("true" | "1"))
}

/// Append the entries of an encoded mapping to a mapping of the template
fn append(target: &mut Node, encoded: Node) {
    if let (Some(entries), Node::Map(encoded, _)) = (target.entries_mut(), encoded) {
        entries.extend(encoded);
    }
}

fn parse_text(text: &str, external_id: u32) -> ParsedScript {
    parse(Arc::new(scan(text, 0, external_id)))
}

// ---------------------------------------------------------------------------
// Parser

fn generate_parser_snapshots(dir: &Path) {
    for path in templates(dir) {
        let Some(template) = read_template(&path, "parser-snapshots") else { continue };
        let out = output_path(&path);
        println!("FILE {}", out.display());
        let mut cases = Vec::new();
        for test in template.get("parser-snapshots").unwrap().children() {
            let name = text(test, "name");
            let input = trim_input(text(test, "input"));
            println!("  TEST {name}");
            let parsed = parse_text(&input, 1);
            let mut item = Map::new();
            item.plain("name", name);
            item.insert("input", Node::literal(input.as_str()));
            if is_true(test, "debug") {
                item.plain("debug", "true");
            }
            item.insert("expected", parser::encode_script(&parsed, &input));
            cases.push(item.into_node());
        }
        write_first_entry(&out, &snapshot_root("parser-snapshots", cases));
    }
}

// ---------------------------------------------------------------------------
// Analyzer, completion and visualize: scripts against a catalog

/// The input of a script node: the `input` of a mapping, or the scalar itself
fn script_input(node: &Node) -> String {
    match node {
        Node::Map(..) if node.has("input") => trim_input(text(node, "input")),
        node => trim_input(node.val().unwrap_or("")),
    }
}

/// Analyze a script against a catalog
fn analyze_script(catalog: &Catalog, input: &str) -> Option<AnalyzedScript> {
    let entry_id = catalog.allocate_entry_id();
    let parsed = Arc::new(parse(Arc::new(scan(input, 0, entry_id))));
    match analyze(parsed, catalog) {
        Ok(analyzed) => Some(analyzed),
        Err(e) => {
            error(&e.message);
            None
        }
    }
}

/// Build the catalog of a case from its `catalog.script` and append the analysis to that node
fn read_catalog(test: &mut Node) -> Catalog {
    let mut catalog = Catalog::new();
    // `capabilities: [vis, board]` offers only those, all without the key
    if let Some(names) = test.get("capabilities") {
        let names = names.children().into_iter().map(|n| n.val().expect("a capability is a name"));
        catalog.set_capabilities(Capabilities::only(names).unwrap_or_else(|e| panic!("{e}")));
    }
    let functions_complete =
        test.get("catalog").and_then(|c| c.get("functions_complete")).and_then(Node::val) == Some("true");
    let Some(script_node) = test.get_mut("catalog").and_then(|c| c.get_mut("script")) else { return catalog };
    if let Some(analyzed) = analyze_script(&catalog, &script_input(script_node)) {
        append(script_node, analyzer::encode_catalog_script(&analyzed));
        if let Err(e) = dashql_snapshots::publish_catalog_script(&mut catalog, analyzed, functions_complete) {
            error(e);
        }
    }
    catalog
}

fn generate_analyzer_snapshots(dir: &Path) {
    for path in templates(dir) {
        let Some(mut template) = read_template(&path, "analyzer-snapshots") else { continue };
        let out = output_path(&path);
        println!("FILE {}", out.display());
        for test in template.get_mut("analyzer-snapshots").unwrap().children_mut() {
            if !test.has("name") {
                continue;
            }
            println!("  TEST {}", text(test, "name"));
            let catalog = read_catalog(test);
            let Some(script_node) = test.get_mut("script") else { continue };
            if let Some(analyzed) = analyze_script(&catalog, &script_input(script_node)) {
                append(script_node, analyzer::encode_script(&analyzed, Some(&catalog)));
            }
        }
        write_first_entry(&out, &template);
    }
}

/// Complete at a cursor and append the encoded completion to the `completions` node
fn complete(
    completions: &mut Node,
    catalog: &Catalog,
    script: (&Arc<ScannedScript>, &Arc<ParsedScript>, &Arc<AnalyzedScript>),
    offset: usize,
    limit: usize,
) {
    let (scanned, parsed, analyzed) = script;
    let view = ScriptView { scanned: Some(scanned), parsed: Some(parsed), analyzed: Some(analyzed), catalog };
    let cursor = ScriptCursor::place(view, offset);
    if cursor.scanner_location.is_none() {
        error("COMPLETION_MISSES_SCANNER_TOKEN");
        return;
    }
    let completion = Completion::compute(&cursor, limit);
    let mut out = Map::new();
    // Completions inside comments have no target symbol, only those of comment tags have candidates
    let Some(loc) = completion.target_symbol.as_ref().map(|t| t.symbol.location) else {
        out.int("no-target", 1);
        if !completion.top_candidates.is_empty() {
            encode_completion(&mut out, &completion);
        }
        append(completions, out.into_node());
        return;
    };
    encode_completion(&mut out, &completion);
    encode_location_text(&mut out, &scanned.text, loc.offset, loc.length, "text");
    append(completions, out.into_node());
}

fn generate_completion_snapshots(dir: &Path) {
    for path in templates(dir) {
        let Some(mut template) = read_template(&path, "completion-snapshots") else { continue };
        let out = output_path(&path);
        println!("FILE {}", out.display());
        for test in template.get_mut("completion-snapshots").unwrap().children_mut() {
            if !test.has("name") {
                continue;
            }
            println!("  TEST {}", text(test, "name"));
            let catalog = read_catalog(test);
            let Some(editor) = test.get_mut("editor") else { continue };
            let input = script_input(editor);
            let entry_id = catalog.allocate_entry_id();
            let scanned = Arc::new(scan(&input, 0, entry_id));
            let parsed = Arc::new(parse(scanned.clone()));
            let analyzed = match analyze(parsed.clone(), &catalog) {
                Ok(analyzed) => Arc::new(analyzed),
                Err(e) => {
                    error(&e.message);
                    continue;
                }
            };
            // The editor node becomes a mapping
            if !editor.is_map() {
                *editor = Node::map();
            }
            append(editor, analyzer::encode_script(&analyzed, None));

            let search = test.get("cursor").and_then(|c| c.get("search"));
            let search_text = search.map(|s| text(s, "text")).unwrap_or("");
            let search_index =
                search.and_then(|s| s.get("index")).and_then(Node::val).map_or(0, |v| v.trim().parse().unwrap_or(0));
            let Some(search_pos) = scanned.text.find(search_text) else {
                error(format!("couldn't locate cursor `{search_text}`"));
                continue;
            };
            let cursor_pos = search_pos + search_index;
            if cursor_pos > scanned.text.len() {
                error("cursor index out of bounds");
                continue;
            }
            let Some(completions) = test.get_mut("completions") else { continue };
            let limit = completions.get("limit").and_then(Node::val).map_or(100, |v| v.trim().parse().unwrap_or(0));
            complete(completions, &catalog, (&scanned, &parsed, &analyzed), cursor_pos, limit);
        }
        write_first_entry(&out, &template);
    }
}

fn generate_visualize_snapshots(dir: &Path) {
    for path in templates(dir) {
        let Some(mut template) = read_template(&path, "visualize-snapshots") else { continue };
        let out = output_path(&path);
        println!("FILE {}", out.display());
        for test in template.get_mut("visualize-snapshots").unwrap().children_mut() {
            if !test.has("name") {
                continue;
            }
            println!("  TEST {}", text(test, "name"));
            // The chart that the columns of a result suggest
            if let Some(columns) = test.get("columns") {
                let columns: Vec<_> = columns
                    .children()
                    .iter()
                    .map(|column| (text(column, "name").to_string(), text(column, "type").to_string()))
                    .collect();
                test.remove("suggestion");
                test.push("suggestion", Node::literal(suggest_snapshot(&columns)));
                continue;
            }
            let catalog = read_catalog(test);
            let Some(script_node) = test.get("script") else { continue };
            let Some(analyzed) = analyze_script(&catalog, &script_input(script_node)) else { continue };
            let Some(spec) = analyzed.visualization_specs.first() else { continue };
            // Stale keys of every renderer are cleared, so switching the renderer leaves no output behind
            for key in VISUALIZE_KEYS {
                test.remove(key);
            }
            append(test, encode_visualize_case(spec, &analyzed).into_node());
        }
        write_first_entry(&out, &template);
    }
}

// ---------------------------------------------------------------------------
// Planner, dataflow and storage migration: fixtures, the encoded result replaces their `expected`

fn generate_fixture_snapshots(dir: &Path, key: &str, encode: impl Fn(&Node) -> Result<Node, String>) {
    for path in templates(dir) {
        let Some(mut template) = read_template(&path, key) else { continue };
        let out = output_path(&path);
        println!("FILE {}", out.display());
        for fixture in template.get_mut(key).unwrap().children_mut() {
            println!("  TEST {}", text(fixture, "name"));
            fixture.remove("expected");
            match encode(fixture) {
                Ok(expected) => fixture.push("expected", expected),
                Err(e) => error(e),
            }
        }
        write_snapshot(&out, ryml::emit_root(&template));
    }
}

// ---------------------------------------------------------------------------
// Formatter

/// The index of a mode in the order the snapshots list the modes
fn mode_index(mode: FormattingMode) -> usize {
    match mode {
        FormattingMode::INLINE => 0,
        FormattingMode::PRETTY => 2,
        _ => 1,
    }
}

/// The formatted outputs of a dialect
fn format_dialect(formatter: &mut Formatter, dialect_str: &str, dialect_node: &Node) -> Node {
    let dialect = parse_formatting_dialect(dialect_str);
    let mut out = Map::new();
    if dialect_node.is_map() && is_true(dialect_node, "skip") {
        out.plain("skip", "true");
        return out.into_node();
    }
    // Only modes with settings other than the defaults are listed in the template
    let mut overrides: [Option<(usize, usize)>; 3] = [None; 3];
    if let Some(formatted) = dialect_node.get("formatted") {
        for f in formatted.children() {
            let mode = parse_formatting_mode(f.get("mode").map(|m| m.val().unwrap_or("")).unwrap_or("compact"));
            let int = |key: &str| f.get(key).map(|v| v.val().unwrap_or("").trim().parse().unwrap_or(0));
            let (indent, width) = (int("indent"), int("width"));
            overrides[mode_index(mode)] = Some((
                indent.unwrap_or(FORMATTING_DEFAULT_INDENTATION_WIDTH),
                width.unwrap_or(FORMATTING_DEFAULT_MAX_WIDTH),
            ));
        }
    }
    let mut entries = Vec::new();
    for mode in [FormattingMode::INLINE, FormattingMode::COMPACT, FormattingMode::PRETTY] {
        let (indent, width) =
            overrides[mode_index(mode)].unwrap_or((FORMATTING_DEFAULT_INDENTATION_WIDTH, FORMATTING_DEFAULT_MAX_WIDTH));
        let mut config = FormattingConfigT::default();
        config.dialect = dialect;
        config.mode = mode;
        config.indentation_width = indent as u32;
        config.max_width = width as u32;
        let formatted = formatter.format(&config);
        let mut entry = Map::new();
        entry.plain("mode", formatting_mode_to_string(mode));
        if indent != FORMATTING_DEFAULT_INDENTATION_WIDTH {
            entry.plain("indent", &indent.to_string());
        }
        if width != FORMATTING_DEFAULT_MAX_WIDTH {
            entry.plain("width", &width.to_string());
        }
        entry.insert("expected", Node::literal(formatted));
        entries.push(entry.into_node());
    }
    out.insert("formatted", Node::seq(entries));
    if let Some(validation) = dialect_node.get("validation") {
        match validation.get("setup").filter(|_| validation.is_map()).and_then(Node::val) {
            Some(setup) => {
                let mut v = Map::new();
                v.insert("setup", Node::literal(setup));
                out.insert("validation", v.into_node());
            }
            None => {
                out.insert("validation", Node::null());
            }
        }
    }
    out.into_node()
}

fn generate_formatter_snapshots(dir: &Path) {
    for path in templates(dir) {
        let Some(template) = read_template(&path, "formatter-snapshots") else { continue };
        let out = output_path(&path);
        println!("FILE {}", out.display());
        let mut cases = Vec::new();
        for test in template.get("formatter-snapshots").unwrap().children() {
            if !test.has("name") || !test.has("input") {
                continue;
            }
            let name = text(test, "name");
            println!("  TEST {name}");
            let input = trim_input(text(test, "input"));
            let parsed = parse_text(&input, 1);
            let mut formatter = Formatter::new(&parsed);
            let mut item = Map::new();
            item.plain("name", name);
            item.insert("input", Node::literal(input.as_str()));
            if let Some(dialects) = test.get("dialects") {
                let mut out_dialects = Map::new();
                for (key, dialect_node) in dialects.entries() {
                    out_dialects.insert(key.as_str(), format_dialect(&mut formatter, key.as_str(), dialect_node));
                }
                item.insert("dialects", out_dialects.into_node());
            }
            cases.push(item.into_node());
        }
        write_first_entry(&out, &snapshot_root("formatter-snapshots", cases));
    }
}

// ---------------------------------------------------------------------------
// Hyper profiles (the structure of Hyper plans)

fn generate_hyper_profile_snapshots(dir: &Path) {
    for path in templates(dir) {
        let Some(template) = read_template(&path, "profile-snapshots") else { continue };
        let out = output_path(&path);
        println!("FILE {}", out.display());
        let mut cases = Vec::new();
        for test in template.get("profile-snapshots").unwrap().children() {
            if !test.has("name") {
                continue;
            }
            let name = text(test, "name");
            println!("  TEST {name}");
            if !test.has("input") {
                continue;
            }
            // The plan is not trimmed
            let input = text(test, "input");
            let encoded = match encode_hyper_profile(input) {
                Ok(encoded) => encoded,
                Err(e) => {
                    error(e);
                    continue;
                }
            };
            let mut item = Map::new();
            item.plain("name", name);
            item.insert("input", Node::literal(input));
            item.0.extend(encoded.0);
            cases.push(item.into_node());
        }
        write_first_entry(&out, &snapshot_root("profile-snapshots", cases));
    }
}

// ---------------------------------------------------------------------------
// Trino progress (recorded statement polls through the Trino adapter)

fn generate_trino_progress_snapshots(dir: &Path, recordings: &Path) {
    for path in templates(dir) {
        let Some(template) = read_template(&path, "trino-progress-snapshots") else { continue };
        let out = output_path(&path);
        println!("FILE {}", out.display());
        let mut cases = Vec::new();
        for test in template.get("trino-progress-snapshots").unwrap().children() {
            let name = text(test, "name");
            println!("  TEST {name}");
            let recording_path = recordings.join(format!("{}.json", text(test, "recording")));
            let encoded = fs::read_to_string(&recording_path)
                .map_err(|e| format!("cannot read {}: {e}", recording_path.display()))
                .and_then(|recording| encode_trino_statement_progress(&recording));
            let encoded = match encoded {
                Ok(encoded) => encoded,
                Err(e) => {
                    error(e);
                    continue;
                }
            };
            let mut item = Map::new();
            item.plain("name", name);
            item.plain("recording", text(test, "recording"));
            item.0.extend(encoded.0);
            cases.push(item.into_node());
        }
        write_first_entry(&out, &snapshot_root("trino-progress-snapshots", cases));
    }
}

// ---------------------------------------------------------------------------
// Trino profiles (the plan of a recording, its statement polls replayed on top)

fn generate_trino_profile_snapshots(dir: &Path, recordings: &Path) {
    for path in templates(dir) {
        let Some(template) = read_template(&path, "trino-profile-snapshots") else { continue };
        let out = output_path(&path);
        println!("FILE {}", out.display());
        let mut cases = Vec::new();
        for test in template.get("trino-profile-snapshots").unwrap().children() {
            let name = text(test, "name");
            println!("  TEST {name}");
            let recording_path = recordings.join(format!("{}.json", text(test, "recording")));
            let encoded = fs::read_to_string(&recording_path)
                .map_err(|e| format!("cannot read {}: {e}", recording_path.display()))
                .and_then(|recording| {
                    let layout = test.has("layout").then(|| text(test, "layout"));
                    encode_trino_profile(&recording, text(test, "source"), layout)
                });
            let encoded = match encoded {
                Ok(encoded) => encoded,
                Err(e) => {
                    error(e);
                    continue;
                }
            };
            let mut item = Map::new();
            item.plain("name", name);
            item.plain("recording", text(test, "recording"));
            item.plain("source", text(test, "source"));
            if test.has("layout") {
                item.plain("layout", text(test, "layout"));
            }
            item.0.extend(encoded.0);
            cases.push(item.into_node());
        }
        write_first_entry(&out, &snapshot_root("trino-profile-snapshots", cases));
    }
}

// ---------------------------------------------------------------------------
// Profile progress (a Hyper plan, input events, the output events)

fn generate_profile_progress_snapshots(dir: &Path) {
    for path in templates(dir) {
        let Some(template) = read_template(&path, "progress-snapshots") else { continue };
        let out = output_path(&path);
        println!("FILE {}", out.display());
        let mut cases = Vec::new();
        for test in template.get("progress-snapshots").unwrap().children() {
            let name = text(test, "name");
            println!("  TEST {name}");
            let (plan, events) = (text(test, "plan"), text(test, "events"));
            let updates = match encode_profile_progress(plan, events) {
                Ok(updates) => updates,
                Err(e) => {
                    error(e);
                    continue;
                }
            };
            let mut item = Map::new();
            item.plain("name", name);
            item.insert("plan", Node::literal(plan));
            item.insert("events", Node::literal(events));
            item.insert("updates", updates);
            cases.push(item.into_node());
        }
        write_first_entry(&out, &snapshot_root("progress-snapshots", cases));
    }
}

// ---------------------------------------------------------------------------
// Diff

fn generate_diff_snapshots(dir: &Path) {
    for path in templates(dir) {
        let Some(template) = read_template(&path, "diff-snapshots") else { continue };
        let out = output_path(&path);
        println!("FILE {}", out.display());
        let mut cases = Vec::new();
        for test in template.get("diff-snapshots").unwrap().children() {
            let name = text(test, "name");
            let source = trim_input(text(test, "source"));
            let target = trim_input(text(test, "target"));
            println!("  TEST {name}");
            let source_parsed = parse_text(&source, 1);
            let target_parsed = parse_text(&target, 2);
            let ops = ScriptDiff::new(&source_parsed, &target_parsed).compute();
            let mut item = Map::new();
            item.plain("name", name);
            item.insert("source", Node::literal(source.as_str()));
            item.insert("target", Node::literal(target.as_str()));
            item.insert("expected", diff::encode_diff(&ops, &source, &target));
            cases.push(item.into_node());
        }
        write_first_entry(&out, &snapshot_root("diff-snapshots", cases));
    }
}

// ---------------------------------------------------------------------------
// Edits: the state after the initial text and after each step

fn generate_edits_snapshots(dir: &Path) {
    for path in templates(dir) {
        let Some(mut template) = read_template(&path, "edits-snapshots") else { continue };
        let out = output_path(&path);
        println!("FILE {}", out.display());
        for case in template.get_mut("edits-snapshots").unwrap().children_mut() {
            println!("  TEST {}", text(case, "name"));
            let outcome = edits::Fixture::from_yaml(&case.to_yaml()).and_then(|f| edits::encode_edits_fixture(&f));
            let outcome = match outcome {
                Ok(outcome) => outcome,
                Err(e) => {
                    error(e);
                    continue;
                }
            };
            // The state of the initial text follows the input
            let Some(entries) = case.entries_mut() else { continue };
            entries.retain(|(key, _)| key.as_str() != "expected");
            let at = entries.iter().position(|(key, _)| key.as_str() == "input").map_or(entries.len(), |i| i + 1);
            entries.insert(at, (ryml::Scalar::new("expected", ryml::ScalarStyle::Auto), outcome.initial));
            let steps = case.get_mut("steps").map(Node::children_mut).unwrap_or_default();
            for (step, state) in steps.into_iter().zip(outcome.steps) {
                step.remove("expected");
                step.push("expected", state);
            }
        }
        write_first_entry(&out, &template);
    }
}

// ---------------------------------------------------------------------------

/// The value of a flag `--name=value`
fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter().find_map(|arg| arg.strip_prefix("--")?.strip_prefix(name)?.strip_prefix('=').map(str::to_string))
}

/// The categories of `--filter`
const CATEGORIES: [&str; 14] = [
    "parser",
    "analyzer",
    "planner",
    "dataflow",
    "completion",
    "formatter",
    "hyper_profile",
    "profile_progress",
    "trino_profile",
    "visualize",
    "diff",
    "edits",
    "storage_migration",
    "backend_sql",
];

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("Usage: snapshotter --source_dir=<dir> [--filter=<category>]");
        println!("Categories: {}. Empty = all.", CATEGORIES.join(", "));
        return ExitCode::SUCCESS;
    }
    let source_dir = flag(&args, "source_dir").unwrap_or_default();
    let filter = flag(&args, "filter").unwrap_or_default();
    if source_dir.is_empty() || !Path::new(&source_dir).exists() {
        println!("Invalid source directory: {source_dir}");
        return ExitCode::FAILURE;
    }
    if !filter.is_empty() && !CATEGORIES.contains(&filter.as_str()) {
        println!("Unknown category: {filter}, expected one of {}", CATEGORIES.join(", "));
        return ExitCode::FAILURE;
    }
    let snapshots = Path::new(&source_dir).join("tests/snapshots");
    let selected = |category: &str| filter.is_empty() || filter == category;
    if selected("parser") {
        generate_parser_snapshots(&snapshots.join("parser"));
    }
    if selected("analyzer") {
        generate_analyzer_snapshots(&snapshots.join("analyzer"));
    }
    if selected("planner") {
        generate_fixture_snapshots(&snapshots.join("planner"), "planner-snapshots", |fixture| {
            planner::encode_planner_fixture(&planner::Fixture::from_node(fixture))
        });
    }
    if selected("dataflow") {
        generate_fixture_snapshots(&snapshots.join("dataflow"), "dataflow-snapshots", |fixture| {
            dataflow::encode_dataflow_fixture(&planner::Fixture::from_node(fixture), dataflow::dense_of(fixture))
        });
    }
    if selected("completion") {
        generate_completion_snapshots(&snapshots.join("completion"));
    }
    if selected("formatter") {
        generate_formatter_snapshots(&snapshots.join("formatter"));
    }
    if selected("hyper_profile") {
        generate_hyper_profile_snapshots(&snapshots.join("profiles").join("hyper").join("tests"));
    }
    if selected("profile_progress") {
        generate_profile_progress_snapshots(&snapshots.join("profiles").join("progress"));
    }
    if selected("trino_profile") {
        let trino = snapshots.join("profiles").join("trino");
        generate_trino_progress_snapshots(&trino.join("progress"), &trino.join("recordings"));
        generate_trino_profile_snapshots(&trino.join("plans"), &trino.join("recordings"));
    }
    if selected("visualize") {
        generate_visualize_snapshots(&snapshots.join("visualize"));
    }
    if selected("diff") {
        generate_diff_snapshots(&snapshots.join("diff"));
    }
    if selected("edits") {
        generate_edits_snapshots(&snapshots.join("edits"));
    }
    if selected("storage_migration") {
        generate_fixture_snapshots(&snapshots.join("storage_migration"), "storage-migration-snapshots", |fixture| {
            storage_migration::encode_storage_migration_case(&fixture.to_yaml())
        });
    }
    if selected("backend_sql") {
        generate_fixture_snapshots(&snapshots.join("backend_sql"), "backend_sql-snapshots", |fixture| {
            backend_sql::encode_backend_sql_fixture(&backend_sql::Fixture::from_yaml(&fixture.to_yaml()))
        });
    }
    match ERRORS.load(Ordering::Relaxed) {
        0 => ExitCode::SUCCESS,
        n => {
            println!("{n} errors");
            ExitCode::FAILURE
        }
    }
}
