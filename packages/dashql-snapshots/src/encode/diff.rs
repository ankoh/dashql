//! The diff snapshots.

use super::{encode_location_text, Map};
use crate::trim_input;
use crate::yaml::{string, YamlExt};
use dashql_buffers::diff::ScriptDiffOpCode;
use dashql_core::script_diff::{DiffOp, ScriptDiff};
use dashql_parser::parser::parse;
use dashql_parser::scanner::scan;
use std::sync::Arc;
use yaml_rust2::Yaml;

/// Encode the operations of a script diff
fn encode_diff(ops: &[DiffOp], source_text: &str, target_text: &str) -> Yaml {
    let items = ops
        .iter()
        .map(|op| {
            let mut m = Map::new();
            m.text("code", op.code.variant_name().unwrap_or(""));
            if let Some(s) = op.source_statement {
                m.int("source-statement", s as i64);
            }
            if let Some(t) = op.target_statement {
                m.int("target-statement", t as i64);
            }
            match op.code {
                ScriptDiffOpCode::UPDATE => {
                    let changes = op
                        .target_changes
                        .iter()
                        .map(|c| {
                            let mut cm = Map::new();
                            encode_location_text(&mut cm, target_text, c.offset, c.length, "text");
                            cm.into_yaml()
                        })
                        .collect();
                    m.insert("target-changes", Yaml::Array(changes));
                }
                ScriptDiffOpCode::DELETE => encode_location_text(
                    &mut m,
                    source_text,
                    op.source_span.offset,
                    op.source_span.length,
                    "source-span",
                ),
                _ => encode_location_text(
                    &mut m,
                    target_text,
                    op.target_span.offset,
                    op.target_span.length,
                    "target-span",
                ),
            }
            m.into_yaml()
        })
        .collect();
    let mut root = Map::new();
    root.insert("ops", Yaml::Array(items));
    root.into_yaml()
}

/// Diff the scripts `source` and `target` of a case
pub fn complete(case: &mut Yaml) -> Result<(), String> {
    let (source, target) = (trim_input(&case.text("source")), trim_input(&case.text("target")));
    let source_parsed = parse(Arc::new(scan(&source, 0, 1)));
    let target_parsed = parse(Arc::new(scan(&target, 0, 2)));
    let ops = ScriptDiff::new(&source_parsed, &target_parsed).compute();
    case.set("expected", encode_diff(&ops, &source, &target));
    case.set("source", string(source));
    case.set("target", string(target));
    Ok(())
}
