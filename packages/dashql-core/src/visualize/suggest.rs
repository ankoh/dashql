//! The chart that a query result suggests: the form follows the types of its columns.

use serde_json::{Map, Value};

/// A column of a query result with the Vega-Lite type of its values: `quantitative`, `temporal`, `nominal` or
/// `ordinal`
#[derive(Debug, Clone, Copy)]
pub struct ChartColumn<'a> {
    /// The name of the column
    pub name: &'a str,
    /// The Vega-Lite type, any other type counts as `nominal`
    pub vegalite_type: &'a str,
}

/// An object of keys and values in their order
fn object<const N: usize>(entries: [(&str, Value); N]) -> Value {
    Value::Object(entries.into_iter().map(|(key, value)| (key.to_string(), value)).collect())
}

/// The field definition of a column in an encoding
fn field(column: &ChartColumn<'_>, vegalite_type: &str) -> Value {
    object([("field", Value::from(column.name)), ("type", Value::from(vegalite_type))])
}

/// The Vega-Lite spec of a new chart of a query result, without data. The first rule that the columns match wins:
///
/// - a temporal and a quantitative column: a line over time, the first quantitative column as y, a series per value of
///   the first categorical column if there is one;
/// - a categorical and a quantitative column: a horizontal bar per category, ranked with the longest on top, an ordinal
///   category keeps its order;
/// - two quantitative columns: the points of the first over the second;
/// - anything else: a bar chart without fields, the chart builder starts with it.
///
/// A categorical column is `nominal` or `ordinal` and keeps its type, a column of any other type is `nominal`.
pub fn suggest_vegalite_spec(columns: &[ChartColumn<'_>]) -> Value {
    let temporal = columns.iter().find(|c| c.vegalite_type == "temporal");
    let quantitative: Vec<_> = columns.iter().filter(|c| c.vegalite_type == "quantitative").collect();
    let categorical = columns.iter().find(|c| !matches!(c.vegalite_type, "temporal" | "quantitative"));
    let category =
        |column: &ChartColumn<'_>| field(column, if column.vegalite_type == "ordinal" { "ordinal" } else { "nominal" });

    match (temporal, quantitative.first(), categorical, quantitative.get(1)) {
        (Some(time), Some(value), series, _) => {
            let mut encoding = Map::new();
            encoding.insert("x".into(), field(time, "temporal"));
            encoding.insert("y".into(), field(value, "quantitative"));
            if let Some(series) = series {
                encoding.insert("color".into(), category(series));
            }
            object([("mark", Value::from("line")), ("encoding", Value::Object(encoding))])
        }
        (_, Some(value), Some(name), _) => {
            let mut y = category(name);
            if let (Value::Object(y), "nominal") = (&mut y, name.vegalite_type) {
                y.insert("sort".into(), Value::from("-x"));
            }
            let encoding = object([("y", y), ("x", field(value, "quantitative"))]);
            object([("mark", Value::from("bar")), ("encoding", encoding)])
        }
        (_, Some(x), _, Some(y)) => {
            let encoding = object([("x", field(x, "quantitative")), ("y", field(y, "quantitative"))]);
            object([("mark", Value::from("point")), ("encoding", encoding)])
        }
        _ => object([("mark", Value::from("bar"))]),
    }
}
