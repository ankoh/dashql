//! The Vega-Lite JSON of a `@vis vegalite` tag: the spec of the tag with the query as data.

use crate::analyzer::{AnalyzedScript, VisRendererSpec, VisualizationSpec};
use serde_json::{Map, Value};

/// Generate the pretty-printed Vega-Lite spec of a visualization
pub fn generate_vegalite_spec(spec: &VisualizationSpec, script: &AnalyzedScript) -> String {
    let mut root = Map::new();
    root.insert("$schema".to_string(), Value::from("https://vega.github.io/schema/vega-lite/v5.json"));
    let mut data = Map::new();
    let parsed = &script.parsed;
    let sql = parsed.nodes.get(spec.ast_node_id as usize).map_or("", |node| parsed.node_text(node));
    data.insert("$sql".to_string(), Value::from(sql));
    root.insert("data".to_string(), Value::Object(data));
    if let VisRendererSpec::VegaLite { spec: vegalite, .. } = &spec.renderer {
        root.extend(vegalite.iter().map(|(k, v)| (k.clone(), v.clone())));
    }
    // A map of JSON values with string keys always serializes
    serde_json::to_string_pretty(&root).unwrap_or_default()
}
