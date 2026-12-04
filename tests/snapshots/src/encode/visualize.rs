//! The visualize snapshot encoders.

use super::{plain, Map};
use crate::ryml::Node;
use dashql_buffers::visualization::{KpiSpecT, MarkdownNodeType};
use dashql_core::analyzer::{AnalyzedScript, DashboardSpec};
use dashql_core::visualize::{suggest_vegalite_spec, ChartColumn, MarkdownDocument, MarkdownNode};

/// Analyze a script of a visualize snapshot case: the catalog script (if any) is analyzed and loaded
/// into the connection layer, then the main script is analyzed
pub fn analyze_scripts(catalog_input: Option<&str>, main_input: &str) -> Result<AnalyzedScript, String> {
    use dashql_core::catalog::{Catalog, CatalogLayer};
    use dashql_parser::parser::parse;
    use dashql_parser::scanner::scan;
    use std::sync::Arc;

    let mut catalog = Catalog::new();
    let analyze_text = |catalog: &Catalog, text: &str| -> Result<AnalyzedScript, String> {
        let entry_id = catalog.allocate_entry_id();
        let parsed = Arc::new(parse(Arc::new(scan(text, 0, entry_id))));
        dashql_core::analyzer::analyze(parsed, catalog).map_err(|e| e.message)
    };
    if let Some(input) = catalog_input {
        let analyzed = analyze_text(&catalog, input)?;
        catalog.load_script(Arc::new(analyzed), CatalogLayer::CONNECTION).map_err(|e| e.message)?;
    }
    analyze_text(&catalog, main_input)
}

/// The snapshot name of a markdown node type
pub fn markdown_node_name(node_type: MarkdownNodeType) -> &'static str {
    match node_type {
        MarkdownNodeType::DOCUMENT => "document",
        MarkdownNodeType::PARAGRAPH => "paragraph",
        MarkdownNodeType::BLOCKQUOTE => "blockquote",
        MarkdownNodeType::LIST_ITEM => "listItem",
        MarkdownNodeType::EMPHASIS => "emphasis",
        MarkdownNodeType::STRONG => "strong",
        MarkdownNodeType::SPAN => "span",
        MarkdownNodeType::HEADING => "heading",
        MarkdownNodeType::LIST => "list",
        MarkdownNodeType::TEXT => "text",
        MarkdownNodeType::FIELD => "field",
        MarkdownNodeType::INLINE_CODE => "inlineCode",
        MarkdownNodeType::CODE_BLOCK => "codeBlock",
        MarkdownNodeType::LINK => "link",
        MarkdownNodeType::IMAGE => "image",
        MarkdownNodeType::HARD_BREAK => "hardBreak",
        MarkdownNodeType::THEMATIC_BREAK => "thematicBreak",
        _ => "none",
    }
}

/// Encode a markdown node and its children
fn encode_markdown_node(node: &MarkdownNode) -> Node {
    let mut map = Map::new();
    map.plain("type", markdown_node_name(node.node_type));
    match node.node_type {
        MarkdownNodeType::TEXT => {
            map.plain("value", &node.value);
        }
        MarkdownNodeType::FIELD => {
            map.plain("field", &node.value);
        }
        MarkdownNodeType::HEADING => {
            map.int("level", node.level as i64);
        }
        MarkdownNodeType::LIST => {
            map.boolean("ordered", node.ordered);
            map.boolean("tight", node.tight);
            if node.ordered {
                map.int("start", node.start as i64);
            }
        }
        MarkdownNodeType::LINK | MarkdownNodeType::IMAGE => {
            map.plain("url", &node.url);
            if !node.title.is_empty() {
                map.plain("title", &node.title);
            }
        }
        MarkdownNodeType::CODE_BLOCK if !node.language.is_empty() => {
            map.plain("language", &node.language);
        }
        _ => {}
    }
    if !node.children.is_empty() {
        map.insert("children", Node::seq(node.children.iter().map(encode_markdown_node).collect()));
    }
    map.into_node()
}

/// Encode a markdown spec
pub fn encode_markdown_spec(spec: &MarkdownDocument) -> Node {
    let mut map = Map::new();
    // Multi-line templates are emitted as block literals
    if spec.template.contains('\n') {
        map.insert("template", Node::literal(spec.template.as_str()));
    } else {
        map.plain("template", &spec.template);
    }
    map.insert("fields", Node::seq(spec.fields.iter().map(|f| plain(f)).collect()));
    map.insert("document", encode_markdown_node(&spec.document));
    map.into_node()
}

/// Encode a dashboard spec
pub fn encode_dashboard_spec(spec: &DashboardSpec) -> Node {
    let mut map = Map::new();
    if let Some(row) = spec.row {
        map.int("row", row as i64);
    }
    if let Some(column) = spec.column {
        map.int("column", column as i64);
    }
    map.int("width", spec.width as i64);
    map.int("height", spec.height as i64);
    map.into_node()
}

/// Encode the packed spec of a KPI card, the one that the app reads
pub fn encode_kpi_spec(spec: &KpiSpecT) -> Node {
    let mut map = Map::new();
    let name = |name: Option<&str>| name.unwrap_or("?").to_ascii_lowercase();
    if let Some(value) = &spec.value_column {
        map.plain("value", value);
    }
    if let Some(x) = &spec.x_column {
        map.plain("x", x);
    }
    map.plain("delta", &name(spec.delta.variant_name()));
    map.plain("chart", &name(spec.chart.variant_name()));
    if let Some(base) = &spec.base_column {
        map.plain("base", base);
    }
    map.plain("better", &name(spec.better.variant_name()));
    if let Some(format) = &spec.format {
        map.quoted("format", format);
    }
    map.into_node()
}

/// The suggested Vega-Lite spec of the columns of a result, as pretty JSON. A column is its name and Vega-Lite type.
pub fn suggest_snapshot(columns: &[(String, String)]) -> String {
    let columns: Vec<_> = columns.iter().map(|(name, vegalite_type)| ChartColumn { name, vegalite_type }).collect();
    serde_json::to_string_pretty(&suggest_vegalite_spec(&columns)).unwrap_or_default()
}
