//! The visualize snapshots.

use super::analyzer::{analyze_script, complete_catalog};
use super::Map;
use crate::trim_input;
use crate::yaml::{string, YamlExt};
use dashql_buffers::visualization::{KpiBetter, KpiChart, KpiSpecT, MarkdownNodeType};
use dashql_core::analyzer::{DashboardSpec, VisRendererSpec};
use dashql_core::visualize::{
    compile_markdown_template, generate_vegalite_spec, pack_kpi_spec, suggest_vegalite_spec, ChartColumn,
    MarkdownDocument, MarkdownNode, VegaLiteType,
};
use yaml_rust2::Yaml;

/// The snapshot name of a markdown node type
fn markdown_node_name(node_type: MarkdownNodeType) -> &'static str {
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
fn encode_markdown_node(node: &MarkdownNode) -> Yaml {
    let mut map = Map::new();
    map.text("type", markdown_node_name(node.node_type));
    match node.node_type {
        MarkdownNodeType::TEXT => {
            map.text("value", &node.value);
        }
        MarkdownNodeType::FIELD => {
            map.text("field", &node.value);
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
            map.text("url", &node.url);
            if !node.title.is_empty() {
                map.text("title", &node.title);
            }
        }
        MarkdownNodeType::CODE_BLOCK if !node.language.is_empty() => {
            map.text("language", &node.language);
        }
        _ => {}
    }
    if !node.children.is_empty() {
        map.insert("children", Yaml::Array(node.children.iter().map(encode_markdown_node).collect()));
    }
    map.into_yaml()
}

/// Encode a markdown spec
fn encode_markdown_spec(spec: &MarkdownDocument) -> Yaml {
    let mut map = Map::new();
    // Multi-line templates are emitted as block literals
    if spec.template.contains('\n') {
        map.insert("template", string(spec.template.as_str()));
    } else {
        map.text("template", &spec.template);
    }
    map.insert("fields", Yaml::Array(spec.fields.iter().map(|f| string(f)).collect()));
    map.insert("document", encode_markdown_node(&spec.document));
    map.into_yaml()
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
pub fn encode_kpi_spec(spec: &KpiSpecT) -> Yaml {
    let mut map = Map::new();
    let name = |name: Option<&str>| name.unwrap_or("?").to_ascii_lowercase();
    if let Some(value) = &spec.value_column {
        map.text("value", value);
    }
    if let Some(x) = &spec.x_column {
        map.text("x", x);
    }
    map.text("delta", &name(spec.delta.variant_name()));
    if spec.chart != KpiChart::LINE {
        map.text("chart", &name(spec.chart.variant_name()));
    }
    if let Some(base) = &spec.base_column {
        map.text("base", base);
    }
    if spec.better != KpiBetter::UP {
        map.text("better", &name(spec.better.variant_name()));
    }
    if let Some(format) = &spec.format {
        map.text("format", format);
    }
    map.into_yaml()
}

/// The visualization of the script of a case: its dashboard placement and the spec of its renderer, the packed spec
/// of `kpi`, the Vega-Lite JSON of `vegalite` and the document of `markdown`. A case with `columns`, the names and
/// Vega-Lite types of the columns of a result, gets the chart that they suggest.
pub fn complete(case: &mut Yaml) -> Result<(), String> {
    if let Some(columns) = case.get("columns") {
        let columns: Vec<_> = columns.items().iter().map(|c| (c.text("name"), c.text("type"))).collect();
        let columns: Vec<_> = columns
            .iter()
            .map(|(name, kind)| ChartColumn { name, vegalite_type: VegaLiteType::from_name(kind) })
            .collect();
        let suggestion = serde_json::to_string_pretty(&suggest_vegalite_spec(&columns)).map_err(|e| e.to_string())?;
        case.set("suggestion", string(suggestion));
        return Ok(());
    }
    let catalog = complete_catalog(case)?;
    let script = case.get("script").ok_or("a case needs a script or columns")?;
    let analyzed = analyze_script(&catalog, &trim_input(&script.text("input")))?;
    let spec = analyzed.visualization_specs.first().ok_or("no visualization spec")?;
    case.set("dashboard", encode_dashboard_spec(&spec.dashboard).into_yaml());
    match &spec.renderer {
        VisRendererSpec::Kpi(kpi) => case.set("kpi", encode_kpi_spec(&pack_kpi_spec(kpi))),
        VisRendererSpec::VegaLite { .. } => case.set("vegalite", string(generate_vegalite_spec(spec, &analyzed))),
        VisRendererSpec::Markdown(template) => {
            case.set("markdown", encode_markdown_spec(&compile_markdown_template(template)))
        }
        VisRendererSpec::Table => {}
    }
    Ok(())
}
