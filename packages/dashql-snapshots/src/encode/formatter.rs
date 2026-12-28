//! The formatter snapshots: the input of a case formatted in every mode for each of its dialects.
//!
//! The template of a dialect lists only the modes with an indentation or width of their own (`formatted`). Its
//! `validation` holds the setup script for the run of the formatted outputs in Hyper
//! (`//packages/dashql-core:formatter_validation_hyper_test`).

use super::Map;
use crate::trim_input;
use crate::yaml::{string, YamlExt};
use dashql_buffers::formatting::{FormattingConfigT, FormattingDialect, FormattingMode};
use dashql_core::formatter::{
    formatting_mode_to_string, Formatter, FORMATTING_DEFAULT_INDENTATION_WIDTH, FORMATTING_DEFAULT_MAX_WIDTH,
};
use dashql_parser::parser::{parse, ParsedScript};
use dashql_parser::scanner::scan;
use std::sync::Arc;
use yaml_rust2::Yaml;

/// Parse a formatting dialect, hyper is the default
pub fn parse_formatting_dialect(value: &str) -> FormattingDialect {
    match value {
        "trino" => FormattingDialect::TRINO,
        _ => FormattingDialect::HYPER,
    }
}

/// Is an output fully formatted, and does it scan and parse without errors?
fn check_coverage(parsed: &ParsedScript, formatter: &Formatter, formatted: &str) -> Result<(), String> {
    if let Some(&node_id) = formatter.unformattable_nodes().first() {
        let node = &parsed.nodes[node_id as usize];
        return Err(format!(
            "unformattable AST node {}/{}",
            node.node_type().variant_name().unwrap_or(""),
            node.attribute_key().variant_name().unwrap_or("")
        ));
    }
    let reparsed = parse(Arc::new(scan(formatted, 0, 1)));
    if !reparsed.scanned.errors.is_empty() || !reparsed.errors.is_empty() {
        return Err(format!("the output has syntax errors:\n{formatted}"));
    }
    Ok(())
}

/// Format the input of a case. Cases named `coverage_*` must be fully formattable, and their outputs must parse again.
pub fn complete(case: &mut Yaml) -> Result<(), String> {
    let input = trim_input(&case.text("input"));
    let coverage = case.text("name").starts_with("coverage_");
    let parsed = parse(Arc::new(scan(&input, 0, 1)));
    let mut formatter = Formatter::new(&parsed);
    case.set("input", string(input.as_str()));
    let dialects = case.get_mut("dialects").and_then(Yaml::as_mut_hash).ok_or("a case needs dialects")?;
    for (dialect, node) in dialects {
        let dialect = dialect.as_str().unwrap_or_default();
        let mut entries = Vec::new();
        for mode in [FormattingMode::INLINE, FormattingMode::COMPACT, FormattingMode::PRETTY] {
            let name = formatting_mode_to_string(mode);
            let settings = node["formatted"].items().iter().find(|f| f.text("mode") == name);
            let mut entry = Map::new();
            entry.text("mode", name);
            // Only a setting other than the default is listed
            let mut setting = |key: &str, default: usize| -> Result<u32, String> {
                let Some(value) = settings.and_then(|s| s.get(key)) else { return Ok(default as u32) };
                let value = value.as_i64().ok_or_else(|| format!("{name} {key}: no number"))?;
                if value != default as i64 {
                    entry.int(key, value);
                }
                Ok(value as u32)
            };
            let mut config = FormattingConfigT::default();
            config.dialect = parse_formatting_dialect(dialect);
            config.mode = mode;
            config.indentation_width = setting("indent", FORMATTING_DEFAULT_INDENTATION_WIDTH)?;
            config.max_width = setting("width", FORMATTING_DEFAULT_MAX_WIDTH)?;
            let formatted = formatter.format(&config);
            let context = |e: String| format!("{dialect} {name}: {e}");
            if formatted.is_empty() {
                return Err(context("the output is empty".into()));
            }
            if coverage {
                check_coverage(&parsed, &formatter, &formatted).map_err(context)?;
            }
            entry.insert("expected", string(formatted));
            entries.push(entry.into_yaml());
        }
        let mut out = Map::new();
        out.insert("formatted", Yaml::Array(entries));
        if let Some(validation) = node.get("validation") {
            out.insert("validation", validation.clone());
        }
        *node = out.into_yaml();
    }
    Ok(())
}
