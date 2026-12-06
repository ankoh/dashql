//! The visualize snapshot encoders.

use super::{plain, Map};
use crate::ryml::Node;
use dashql_buffers::visualization::{KpiBetter, KpiChart, KpiSpecT, MarkdownNodeType};
use dashql_core::analyzer::{AnalyzedScript, DashboardSpec, VisRendererSpec, VisualizationSpec};
use dashql_core::visualize::{
    compile_markdown_template, generate_vegalite_spec, pack_kpi_spec, suggest_vegalite_spec, ChartColumn,
    MarkdownDocument, MarkdownNode, VegaLiteType,
};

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

/// Encode a dashboard spec, its row and column only if set
pub fn encode_dashboard_spec(spec: &DashboardSpec) -> Map {
    let mut map = Map::new();
    if let Some(row) = spec.row {
        map.int("row", row as i64);
    }
    if let Some(column) = spec.column {
        map.int("column", column as i64);
    }
    map.int("width", spec.width as i64);
    map.int("height", spec.height as i64);
    map
}

/// Encode the packed spec of a KPI card, the one that the app reads. The chart is a line and a rise is good unless the
/// tag says otherwise.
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
    if spec.chart != KpiChart::LINE {
        map.plain("chart", &name(spec.chart.variant_name()));
    }
    if let Some(base) = &spec.base_column {
        map.plain("base", base);
    }
    if spec.better != KpiBetter::UP {
        map.plain("better", &name(spec.better.variant_name()));
    }
    if let Some(format) = &spec.format {
        map.quoted("format", format);
    }
    map.into_node()
}

/// The keys of a visualize case that the snapshotter writes, the other keys are the inputs of the case
pub const VISUALIZE_KEYS: [&str; 4] = ["dashboard", "kpi", "vegalite", "markdown"];

/// Encode the visualization of a visualize case: its dashboard placement and the spec of its renderer, the packed spec
/// of `kpi`, the Vega-Lite JSON of `vegalite` and the document of `markdown`
pub fn encode_visualize_case(spec: &VisualizationSpec, script: &AnalyzedScript) -> Map {
    let mut out = Map::new();
    out.insert("dashboard", encode_dashboard_spec(&spec.dashboard).into_node());
    match &spec.renderer {
        VisRendererSpec::Kpi(kpi) => {
            out.insert("kpi", encode_kpi_spec(&pack_kpi_spec(kpi)));
        }
        VisRendererSpec::VegaLite { .. } => {
            out.insert("vegalite", Node::literal(generate_vegalite_spec(spec, script)));
        }
        VisRendererSpec::Markdown(template) => {
            out.insert("markdown", encode_markdown_spec(&compile_markdown_template(template)));
        }
        VisRendererSpec::Table => {}
    }
    out
}

/// The suggested Vega-Lite spec of the columns of a result, as pretty JSON. A column is its name and Vega-Lite type.
pub fn suggest_snapshot(columns: &[(String, String)]) -> String {
    let columns: Vec<_> =
        columns.iter().map(|(name, t)| ChartColumn { name, vegalite_type: VegaLiteType::from_name(t) }).collect();
    serde_json::to_string_pretty(&suggest_vegalite_spec(&columns)).unwrap_or_default()
}
