//! The visualize snapshots (tests/snapshots/visualize/*.yaml).
//!
//! A case compares the dashboard placement and the spec of its renderer: the Vega-Lite JSON of `vegalite`, the document
//! of `markdown` and the packed spec of `kpi`. A case with `columns` compares the chart that the columns of a result
//! suggest.

use dashql_snapshots::encode::analyzer::{analyze_case, compare_script};
use dashql_snapshots::encode::visualize::{encode_visualize_case, suggest_snapshot, VISUALIZE_KEYS};
use dashql_snapshots::{
    capabilities_of, compare_keys, functions_complete_of, load_category, run, trim_input, Arguments, Failed, Trial,
    Yaml,
};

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
    let catalog_input = node["catalog"]["script"]["input"].as_str().map(trim_input);
    let script_input = node["script"]["input"].as_str().map(trim_input).unwrap_or_default();
    let (catalog_yaml, _, analyzed) =
        analyze_case(capabilities_of(node), catalog_input.as_deref(), functions_complete_of(node), &script_input)?;
    // The snapshot shows the analysis of the catalog script, like the analyzer snapshots
    if let Some(catalog_yaml) = catalog_yaml {
        compare_script(&node["catalog"]["script"], &catalog_yaml).map_err(|e| format!("catalog: {e}"))?;
    }
    let spec = analyzed.visualization_specs.first().ok_or("no visualization spec")?;
    compare_keys(&VISUALIZE_KEYS, node, &encode_visualize_case(spec, &analyzed).into_yaml())
}

fn main() {
    let args = Arguments::from_args();
    let mut trials = Vec::new();
    for case in load_category("visualize").expect("cannot load visualize snapshots") {
        trials.push(Trial::test(case.trial_name(), move || run_case(&case.node).map_err(Failed::from)));
    }
    run(&args, trials).exit();
}
