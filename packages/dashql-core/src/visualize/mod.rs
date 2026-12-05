//! The renderer specs of the visualizations of `@vis` tags.
//!
//! - `vegalite_generator`: the Vega-Lite JSON of an analyzed visualization
//! - `markdown`: the Markdown row template compiled into a document tree, parsed with
//!   pulldown-cmark
//! - `pack_kpi_spec`: the columns, the delta, the chart, the base, the better direction and the format of a KPI card
//! - `suggest_vegalite_spec`: the Vega-Lite spec of a new chart, its form follows the types of the columns of a result
//!
//! The functions are pure, callers cache the results.

mod markdown;
mod suggest;
mod vegalite_generator;

pub(crate) use markdown::markdown_placeholders;
pub use markdown::{compile_markdown_template, compile_markdown_text, MarkdownDocument, MarkdownNode};
pub use suggest::{suggest_vegalite_spec, ChartColumn, VegaLiteType};
pub use vegalite_generator::generate_vegalite_spec;

use crate::analyzer::KpiSpec;
use dashql_buffers::visualization::KpiSpecT;

/// The KPI card of a `@vis kpi` tag
pub fn pack_kpi_spec(spec: &KpiSpec) -> KpiSpecT {
    let mut out = KpiSpecT::default();
    out.value_column = spec.value.clone();
    out.x_column = spec.x.clone();
    out.delta = spec.delta;
    out.chart = spec.chart;
    out.base_column = spec.base.clone();
    out.better = spec.better;
    out.format = spec.format.clone();
    out
}

#[cfg(test)]
mod tests;
