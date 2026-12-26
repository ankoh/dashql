//! The completion snapshots.

use super::{encode_location_text, object_id_text, plain, Map};
use crate::encode::analyzer::{analyze_script, complete_catalog, encode_script};
use crate::ryml::Node;
use crate::trim_input;
use dashql_buffers::analyzer::NameTag;
use dashql_buffers::completion::CandidateTag;
use dashql_core::completion::{CandidateInfo, CandidateObjectRef, Completion};
use dashql_core::cursor::{ScriptCursor, ScriptView};
use dashql_core::utils::quote_identifier;
use std::sync::Arc;

/// The names of the set bits of a tag bitset, in bit order
fn tag_names(value: u32, bits: u32, name: impl Fn(u32) -> Option<&'static str>) -> Vec<Node> {
    (0..bits).map(|b| 1u32 << b).filter(|tag| value & tag != 0).map(|tag| plain(name(tag).unwrap_or(""))).collect()
}

fn insert_tags(map: &mut Map, key: &str, tags: Vec<Node>) {
    if !tags.is_empty() {
        map.insert(key, Node::flow_seq(tags));
    }
}

fn candidate_tag_names(value: u32) -> Vec<Node> {
    tag_names(value, 32, |t| CandidateTag(t).variant_name())
}

/// Encode what a list shows about a catalog object: its detail and its columns, a table of names and types on one line
fn insert_info(out: &mut Map, info: &CandidateInfo) {
    if let Some(detail) = &info.detail {
        out.quoted("detail", detail);
    }
    if let Some(description) = &info.description {
        out.quoted("description", description);
    }
    for (key, fields) in [("columns", &info.columns), ("parameters", &info.parameters)] {
        if fields.is_empty() {
            continue;
        }
        let fields = fields
            .iter()
            .map(|field| {
                let detail = field.detail.iter().map(|detail| format!(" {detail}"));
                let description = field.description.iter().map(|description| format!(": {description}"));
                Node::dquo(detail.chain(description).fold(field.name.clone(), |text, part| text + &part))
            })
            .collect();
        out.insert(key, Node::flow_seq(fields));
    }
}

/// Encode a completion, without the limit and text keys
pub fn encode_completion(out: &mut Map, completion: &Completion) {
    let cursor = completion.cursor;
    let text = &cursor.script.scanned.unwrap().text;
    out.plain("strategy", completion.strategy.variant_name().unwrap_or(""));
    if completion.dot_completion {
        out.int("dot", 1);
    }
    if let (Some(node_id), Some(parsed)) = (cursor.ast_node_id, cursor.script.parsed) {
        out.plain("symbol", parsed.nodes[node_id as usize].node_type().variant_name().unwrap_or(""));
        let relative = completion.target_symbol.map(|t| t.relative_pos.variant_name().unwrap_or("")).unwrap_or("");
        out.plain("relative", relative);
    }
    if let Some(error) = &completion.syntax_error {
        let mut e = Map::new();
        e.int("line", error.line as i64);
        e.quoted("message", &error.message);
        if !error.hint.is_empty() {
            e.quoted("hint", &error.hint);
        }
        encode_location_text(&mut e, text, error.location.offset, error.location.length, "text");
        out.insert("syntax-error", e.into_node());
    }
    let entries = completion
        .top_candidates
        .iter()
        .map(|candidate| {
            let mut m = Map::new();
            m.plain("value", &candidate.completion_text);
            if let Some(continuation) = candidate.keyword_continuation {
                m.plain("keyword-continuation", continuation);
            }
            insert_tags(
                &mut m,
                "name-tags",
                tag_names(candidate.coarse_name_tags as u32, 8, |t| NameTag(t as u8).variant_name()),
            );
            insert_tags(&mut m, "candidate-tags", candidate_tag_names(candidate.candidate_tags));
            let loc = candidate.target_location;
            encode_location_text(&mut m, text, loc.offset(), loc.length(), "location");
            let qualified = candidate.target_location_qualified;
            if qualified.offset() != 0 || qualified.length() != 0 {
                encode_location_text(&mut m, text, qualified.offset(), qualified.length(), "location-qualified");
            }
            let objects = candidate
                .catalog_objects
                .iter()
                .map(|&co| {
                    let object = &completion.candidate_objects[co];
                    let mut o = Map::new();
                    let (kind, id) = match object.object {
                        CandidateObjectRef::Database(id) => ("database", format!("{}", id.unpack_database_id())),
                        CandidateObjectRef::Schema(id) => {
                            let (db, schema) = id.unpack_schema_id();
                            ("schema", format!("{db}.{schema}"))
                        }
                        CandidateObjectRef::Table(loc) => {
                            let table = completion.table(loc).expect("table");
                            let (db, schema) = table.catalog_schema_id.unpack_schema_id();
                            ("table", format!("{db}.{schema}.{}", object_id_text(table.table_id())))
                        }
                        CandidateObjectRef::Column(loc) => {
                            let table = completion.table(loc.table).expect("table");
                            let (db, schema) = table.catalog_schema_id.unpack_schema_id();
                            let (table_id, column) =
                                table.table_columns[loc.column as usize].object_id.unpack_table_column_id();
                            ("column", format!("{db}.{schema}.{}.{column}", object_id_text(table_id)))
                        }
                        CandidateObjectRef::Function(loc) => {
                            let function = &completion.entry_data(loc.entry).expect("entry").function_declarations
                                [loc.index as usize];
                            let (db, schema) = function.catalog_schema_id.unpack_schema_id();
                            ("function", format!("{db}.{schema}.{}", object_id_text(function.function_id())))
                        }
                    };
                    o.plain("type", kind);
                    o.quoted("id", &id);
                    insert_tags(&mut o, "candidate-tags", candidate_tag_names(object.candidate_tags));
                    if !object.qualified_name.is_empty() {
                        let name: Vec<String> = object.qualified_name.iter().map(|n| quote_identifier(n)).collect();
                        o.plain("qualified", &name.join("."));
                        o.int("qualified-idx", object.qualified_name_target_idx as i64);
                        o.int("prefer-qualified", object.prefer_qualified as i64);
                    }
                    insert_info(&mut o, &object.info);
                    o.into_node()
                })
                .collect();
            m.insert("objects", Node::seq(objects));
            m.into_node()
        })
        .collect();
    out.insert("entries", Node::seq(entries));
}

/// Analyze the catalog and the editor script of a case, and complete at its cursor, `index` bytes after the beginning
/// of the first occurrence of `text` (`cursor.search`)
pub fn complete(case: &mut Node) -> Result<(), String> {
    let catalog = complete_catalog(case)?;
    let editor = case.get_mut("editor").ok_or("a case needs an editor")?;
    let analyzed = Arc::new(analyze_script(&catalog, &trim_input(editor.text("input")))?);
    editor.extend(encode_script(&analyzed, None));

    let (parsed, scanned) = (&analyzed.parsed, &analyzed.parsed.scanned);
    let search = case.get("cursor").and_then(|c| c.get("search")).ok_or("a case needs a cursor")?;
    let search_text = search.text("text");
    let found = scanned.text.find(search_text).ok_or_else(|| format!("couldn't locate cursor `{search_text}`"))?;
    let offset = found + search.text("index").parse::<usize>().map_err(|e| format!("cursor index: {e}"))?;
    if offset > scanned.text.len() {
        return Err("cursor index out of bounds".into());
    }
    let view =
        ScriptView { scanned: Some(scanned), parsed: Some(parsed), analyzed: Some(&analyzed), catalog: &catalog };
    let cursor = ScriptCursor::place(view, offset);
    if cursor.scanner_location.is_none() {
        return Err("the cursor misses the scanner tokens".into());
    }
    let completions = case.get_mut("completions").ok_or("a case needs completions")?;
    let limit = completions.text("limit").parse().map_err(|e| format!("completions limit: {e}"))?;
    let completion = Completion::compute(&cursor, limit);
    let mut out = Map::new();
    // Completions inside comments have no target symbol, only those of comment tags have candidates
    if completion.target_symbol.is_none() {
        out.int("no-target", 1);
    }
    if completion.target_symbol.is_some() || !completion.top_candidates.is_empty() {
        encode_completion(&mut out, &completion);
    }
    if let Some(target) = completion.target_symbol {
        let loc = target.symbol.location;
        encode_location_text(&mut out, &scanned.text, loc.offset, loc.length, "text");
    }
    completions.extend(out.into_node());
    Ok(())
}
