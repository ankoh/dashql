//! The visualize snapshots (tests/snapshots/visualize/*.yaml).
//!
//! Renderers other than `markdown`, including `table`, compare the Vega-Lite JSON, a KPI card also its packed spec. A
//! case with `columns` compares the chart that the columns of a result suggest.

use dashql_core::analyzer::VisRendererSpec;
use dashql_core::visualize::{compile_markdown_template, generate_vegalite_spec, pack_kpi_spec};
use dashql_snapshots::encode::analyzer::{analyze_case, compare_script};
use dashql_snapshots::encode::visualize::{
    analyze_scripts, encode_dashboard_spec, encode_kpi_spec, encode_markdown_spec, suggest_snapshot,
};
use dashql_snapshots::{compare, load_category, run, Arguments, Failed, Trial, Yaml};

/// Trim spaces and line breaks at both ends
fn trim(input: &str) -> String {
    input.trim_matches([' ', '\n']).to_string()
}

/// A block literal without trailing line breaks
fn expected_text(node: &Yaml) -> String {
    node.as_str().unwrap_or_default().trim_end_matches('\n').to_string()
}

/// The suggested chart of the columns of a case
fn run_suggestion_case(node: &Yaml, columns: &[Yaml]) -> Result<(), String> {
    let columns: Vec<_> = columns
        .iter()
        .map(|column| {
            let text = |key: &str| column[key].as_str().unwrap_or_default().to_string();
            (text("name"), text("type"))
        })
        .collect();
    let suggestion = suggest_snapshot(&columns);
    let expected = expected_text(&node["suggestion"]);
    if suggestion != expected {
        return Err(format!("suggestion differs\nexpected:\n{expected}\nactual:\n{suggestion}"));
    }
    Ok(())
}

fn run_case(node: &Yaml) -> Result<(), String> {
    if let Some(columns) = node["columns"].as_vec() {
        return run_suggestion_case(node, columns);
    }
    let catalog_input = node["catalog"]["script"]["input"].as_str().map(trim);
    let script_input = node["script"]["input"].as_str().map(trim).unwrap_or_default();
    // The snapshot shows the analysis of the catalog script, like the analyzer snapshots
    if let (Some(catalog_yaml), _) = analyze_case(None, catalog_input.as_deref(), false, &script_input)? {
        compare_script(&node["catalog"]["script"], &catalog_yaml).map_err(|e| format!("catalog: {e}"))?;
    }
    let analyzed = analyze_scripts(catalog_input.as_deref(), &script_input)?;
    let spec = analyzed.visualization_specs.first().ok_or("no visualization spec")?;

    if !matches!(node["dashboard"], Yaml::BadValue) {
        compare(&node["dashboard"], &encode_dashboard_spec(&spec.dashboard).to_yaml())
            .map_err(|e| format!("dashboard: {e}"))?;
    }

    // The snapshotter writes the packed spec of a KPI card, a missing one is a stale snapshot
    if let VisRendererSpec::Kpi(kpi) = &spec.renderer {
        compare(&node["kpi"], &encode_kpi_spec(&pack_kpi_spec(kpi)).to_yaml()).map_err(|e| format!("kpi: {e}"))?;
    }

    if let VisRendererSpec::Markdown(template) = &spec.renderer {
        // The snapshotter always writes the spec of the renderer, a missing one is a stale snapshot
        let markdown = compile_markdown_template(template);
        compare(&node["markdown"], &encode_markdown_spec(&markdown).to_yaml()).map_err(|e| format!("markdown: {e}"))?;
        return Ok(());
    }

    let vegalite = generate_vegalite_spec(spec, &analyzed);
    if matches!(node["vegalite"], Yaml::BadValue) {
        return Err("vegalite: missing in the snapshot".to_string());
    }
    let expected = expected_text(&node["vegalite"]);
    if vegalite != expected {
        return Err(format!("vegalite differs\nexpected:\n{expected}\nactual:\n{vegalite}"));
    }
    Ok(())
}

fn main() {
    let args = Arguments::from_args();
    let mut trials = Vec::new();
    for case in load_category("visualize").expect("cannot load visualize snapshots") {
        trials.push(Trial::test(case.trial_name(), move || run_case(&case.node).map_err(Failed::from)));
    }
    run(&args, trials).exit();
}
