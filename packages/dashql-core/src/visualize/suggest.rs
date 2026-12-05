//! The chart that a query result suggests: the form follows the types of its columns.

use serde_json::{Map, Value};

/// The Vega-Lite type of the values of a column
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VegaLiteType {
    Quantitative,
    Temporal,
    Ordinal,
    Nominal,
}

impl VegaLiteType {
    /// The type of a Vega-Lite name, `quantitative`, `temporal`, `ordinal` or `nominal`; any other name is `nominal`
    pub fn from_name(name: &str) -> Self {
        match name {
            "quantitative" => VegaLiteType::Quantitative,
            "temporal" => VegaLiteType::Temporal,
            "ordinal" => VegaLiteType::Ordinal,
            _ => VegaLiteType::Nominal,
        }
    }

    /// The Vega-Lite name of the type
    pub fn name(self) -> &'static str {
        match self {
            VegaLiteType::Quantitative => "quantitative",
            VegaLiteType::Temporal => "temporal",
            VegaLiteType::Ordinal => "ordinal",
            VegaLiteType::Nominal => "nominal",
        }
    }
}

/// A column of a query result with the Vega-Lite type of its values
#[derive(Debug, Clone, Copy)]
pub struct ChartColumn<'a> {
    /// The name of the column
    pub name: &'a str,
    /// The Vega-Lite type
    pub vegalite_type: VegaLiteType,
}

/// An object of keys and values in their order
fn object<const N: usize>(entries: [(&str, Value); N]) -> Value {
    Value::Object(entries.into_iter().map(|(key, value)| (key.to_string(), value)).collect())
}

/// The field definition of a column in an encoding
fn field(column: &ChartColumn<'_>) -> Value {
    object([("field", Value::from(column.name)), ("type", Value::from(column.vegalite_type.name()))])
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
/// A categorical column is `nominal` or `ordinal`.
pub fn suggest_vegalite_spec(columns: &[ChartColumn<'_>]) -> Value {
    let temporal = columns.iter().find(|c| c.vegalite_type == VegaLiteType::Temporal);
    let quantitative: Vec<_> = columns.iter().filter(|c| c.vegalite_type == VegaLiteType::Quantitative).collect();
    let categorical = columns.iter().find(|c| matches!(c.vegalite_type, VegaLiteType::Ordinal | VegaLiteType::Nominal));

    match (temporal, quantitative.first(), categorical, quantitative.get(1)) {
        (Some(time), Some(value), series, _) => {
            let mut encoding = Map::new();
            encoding.insert("x".into(), field(time));
            encoding.insert("y".into(), field(value));
            if let Some(series) = series {
                encoding.insert("color".into(), field(series));
            }
            object([("mark", Value::from("line")), ("encoding", Value::Object(encoding))])
        }
        (_, Some(value), Some(name), _) => {
            let mut y = field(name);
            if let (Value::Object(y), VegaLiteType::Nominal) = (&mut y, name.vegalite_type) {
                y.insert("sort".into(), Value::from("-x"));
            }
            let encoding = object([("y", y), ("x", field(value))]);
            object([("mark", Value::from("bar")), ("encoding", encoding)])
        }
        (_, Some(x), _, Some(y)) => {
            let encoding = object([("x", field(x)), ("y", field(y))]);
            object([("mark", Value::from("point")), ("encoding", encoding)])
        }
        _ => object([("mark", Value::from("bar"))]),
    }
}
