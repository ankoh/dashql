//! Visualizations from `@vis`, `@board` and `@flow` comment tags.
//!
//! A statement is visualized by the tags among its description comments:
//!
//! ```sql
//! /* @vis vegalite {"mark": "bar", "encoding": {"x": {"field": "region"}}}
//!    @board width=6 height=3 */
//! select region, revenue from sales;
//! ```
//!
//! A `@vis` tag starts with its kind. `vegalite` takes a Vega-Lite spec as JSON object without `data`, after an optional
//! `highlight=..` arg on the line of the tag, the column of its emphasis,
//! `markdown` takes a row template, `kpi` the columns of its value and of its x axis and its delta as `key=value`
//! args, and `table` takes nothing. `@board` takes the dashboard placement as
//! `key=value` args, on any statement: the board places a script by the `@board` of its last statement, a statement
//! without a renderer is a collapsed card. A statement has at most one renderer (`vegalite`, `markdown`, `kpi` or
//! `table`)
//! and at most one board placement, the first one wins. `@flow` takes the placement of the script on the dataflow
//! canvas as `x=.. y=.. width=.. height=..`, each part optional, on any statement, and a script has at most one, the
//! first one in statement order wins.
//! Older scripts write `@vis board` (or `@vis card`) and `@vis flow`, they are read like `@board` and
//! `@flow`. Problems are warnings with a span inside the comment.

use super::state::AnalysisState;
use super::types::*;
use super::AnalyzedScript;
use crate::annotation::{starts_with_tag, Annotation};
use crate::vis_args::{scan_args, vegalite_args_end, ArgValue};
use crate::vis_text::{JsonScanner, JsonSlot, TagText};
use dashql_buffers::analyzer::AnalyzerErrorType;
use dashql_buffers::parser::{CommentBlockType, StatementType};
use dashql_buffers::visualization::{KpiBetter, KpiChart, KpiDelta};
use dashql_parser::comment_blocks::CommentBlock;
use dashql_parser::span::TextSpan;
use serde_json::{Map, Value};
use std::collections::HashSet;

/// The tag of visualizations
pub(crate) const VIS_TAG: &str = "vis";
/// The tag of the dashboard placement of a visualization
pub(crate) const BOARD_TAG: &str = "board";
/// The tag of the position of a script on the dataflow canvas
pub(crate) const FLOW_TAG: &str = "flow";
/// The renderers of a visualization, the kinds of `@vis` that visualize a query
pub const RENDERERS: &[&str] = &["vegalite", "markdown", "kpi", "table"];
/// The args of `@board`
pub(crate) const BOARD_ARGS: [&str; 4] = ["row", "column", "width", "height"];
/// The args of `@flow`
pub(crate) const FLOW_ARGS: [&str; 4] = ["x", "y", "width", "height"];
/// The args of `@vis kpi`
pub(crate) const KPI_ARGS: [&str; 7] = ["value", "x", "delta", "chart", "base", "better", "format"];
/// The args of `@vis vegalite`, before its JSON
pub(crate) const VEGALITE_ARGS: [&str; 1] = ["highlight"];
/// The dashboard grid has 12 columns
pub(crate) const GRID_COLUMNS: i32 = 12;

/// The tag that a comment tag stands for, by its name and, for `@vis`, its kind: `@board`, `@flow` and the
/// `@vis board`, `@vis card` and `@vis flow` of older scripts are the board placement and the flow position, any other
/// `@vis` is a visualization. None for the tags outside of the visualization.
pub(crate) fn vis_family_tag(name: &str, kind: &str) -> Option<&'static str> {
    match (name, kind) {
        (BOARD_TAG, _) | (VIS_TAG, "board" | "card") => Some(BOARD_TAG),
        (FLOW_TAG, _) | (VIS_TAG, "flow") => Some(FLOW_TAG),
        (VIS_TAG, _) => Some(VIS_TAG),
        _ => None,
    }
}
/// The output columns listed in the message of an unknown field
const LISTED_COLUMNS: usize = 8;

/// Split at the first whitespace, the rest starts at the next non-whitespace byte
fn split_word(text: &str, from: usize) -> (usize, usize, usize) {
    let bytes = text.as_bytes();
    let span = |at: usize, whitespace: bool| {
        at + bytes.get(at..).unwrap_or_default().iter().take_while(|b| b.is_ascii_whitespace() == whitespace).count()
    };
    let begin = span(from, true);
    let end = span(begin, false);
    let rest = span(end, true);
    (begin, end, rest)
}

fn warn(state: &mut AnalysisState, span: TextSpan, message: String) {
    state.warn_at(AnalyzerErrorType::INVALID_VIS_TAG, span, message);
}

fn warn_layout(state: &mut AnalysisState, span: TextSpan, message: &str) {
    state.warn_at(AnalyzerErrorType::INVALID_DASHBOARD_LAYOUT, span, message.to_string());
}

/// The names of the output columns of a statement, None if they are not fully known
fn statement_columns(state: &AnalysisState, root: u32) -> Option<HashSet<String>> {
    let mut scope = state.out.scope(*state.out.name_scopes_by_root_node.get(&root)?)?;
    // Set operations expose the columns of their left input
    if let (true, Some(&left)) = (scope.output_columns.is_empty(), scope.child_scopes.first()) {
        scope = state.out.scope(left)?;
    }
    // A star over a relation with an unknown schema hides columns
    if scope.result_targets.iter().any(|rt| rt.is_star) {
        let unknown = scope.sources.iter().any(|s| match &s.table {
            ReferencedTable::Table(loc) => state.table(*loc).is_none(),
            ReferencedTable::Unresolved(_) => true,
            _ => false,
        });
        if unknown || scope.output_columns.is_empty() {
            return None;
        }
    }
    Some(scope.output_columns.iter().map(|c| c.column_name.text.to_string()).collect())
}

/// Collect the `field` references and the names that the spec defines itself (`as`)
fn collect_fields<'v>(value: &'v Value, fields: &mut Vec<&'v str>, defined: &mut HashSet<&'v str>) {
    match value {
        Value::Object(object) => collect_object_fields(object, fields, defined),
        Value::Array(values) => values.iter().for_each(|v| collect_fields(v, fields, defined)),
        _ => {}
    }
}

fn collect_object_fields<'v>(
    object: &'v Map<String, Value>,
    fields: &mut Vec<&'v str>,
    defined: &mut HashSet<&'v str>,
) {
    for (key, value) in object {
        match (key.as_str(), value) {
            ("field", Value::String(field)) => fields.push(field),
            ("as", Value::String(name)) => {
                defined.insert(name);
            }
            ("as", Value::Array(names)) => defined.extend(names.iter().filter_map(Value::as_str)),
            _ => collect_fields(value, fields, defined),
        }
    }
}

/// The location of a `field` value in the JSON text
fn find_field(json: &str, field: &str) -> Option<(usize, usize)> {
    let text = json.as_bytes();
    JsonScanner::new(text)
        .find(|t| {
            matches!(&t.slot, Some(JsonSlot::Value(key)) if key == "field") && t.string(text).as_deref() == Some(field)
        })
        .map(|t| (t.begin, t.end))
}

/// The parsed `@vis` tags of a statement
#[derive(Default)]
struct StatementTags {
    /// The renderer and the tag that named it
    renderer: Option<(&'static str, TextSpan)>,
    /// The Vega-Lite spec
    vegalite: Option<Map<String, Value>>,
    /// The boolean column of the emphasis of the Vega-Lite spec
    highlight: Option<String>,
    /// The Markdown row template
    markdown: Option<String>,
    /// The KPI card
    kpi: Option<KpiSpec>,
    /// The args of the dashboard placement, `row`, `column`, `width` and `height`, and the tag that set them. They are
    /// normalized once the renderer is known, which gives the default size.
    board: Option<(BoardArgs, TextSpan)>,
}

/// The `row`, `column`, `width` and `height` of `@board`
type BoardArgs = [Option<(i64, TextSpan)>; 4];

impl StatementTags {
    fn set_renderer(&mut self, state: &mut AnalysisState, renderer: &'static str, span: TextSpan) -> bool {
        if let Some((first, _)) = self.renderer {
            warn(state, span, format!("the statement is already visualized by @vis {first}, this tag is ignored"));
            return false;
        }
        self.renderer = Some((renderer, span));
        true
    }

    /// Read `@vis vegalite`: the args on the line of the tag after the kind, which ends at `args`, the column
    /// `highlight`, and the spec as JSON object
    fn read_vegalite(
        &mut self,
        state: &mut AnalysisState,
        tag: &TagText,
        args: usize,
        kind: TextSpan,
        columns: Option<&HashSet<String>>,
    ) {
        let args_end = vegalite_args_end(&tag.text, args);
        let [highlight] = read_arg_values(state, tag, args..args_end, "vis vegalite", VEGALITE_ARGS);
        self.highlight = read_column(state, highlight, "vis vegalite", "highlight", columns);
        // The JSON starts at its first token, the lines and columns of its errors count from there
        let (body, _, _) = split_word(&tag.text, args_end);
        let json = tag.text.get(body..).unwrap_or("");
        if json.trim().is_empty() {
            warn(state, kind, "@vis vegalite needs a Vega-Lite spec as JSON object".into());
            return;
        }
        let mut spec = match serde_json::from_str::<Value>(json) {
            Ok(Value::Object(spec)) => spec,
            Ok(_) => {
                warn(
                    state,
                    tag.span(body, tag.text.len().min(body + 1)),
                    "the Vega-Lite spec must be a JSON object".into(),
                );
                return;
            }
            Err(e) => {
                // serde_json counts lines and columns from 1, the columns in bytes
                let line_begin = json.split('\n').take(e.line().saturating_sub(1)).map(|l| l.len() + 1).sum::<usize>();
                let at = (body + line_begin + e.column().saturating_sub(1)).min(tag.text.len());
                let line_end = tag.text.get(at..).and_then(|rest| rest.find('\n')).map_or(tag.text.len(), |n| at + n);
                warn(state, tag.span(at, line_end.max(at)), format!("invalid Vega-Lite JSON: {e}"));
                return;
            }
        };
        if spec.remove("data").is_some() {
            let span = find_key(json, "data").map_or(kind, |(b, e)| tag.span(body + b, body + e));
            warn(state, span, "data is ignored, the statement is the data of the chart".into());
        }
        if let Some(columns) = columns {
            let (mut fields, mut defined) = (Vec::new(), HashSet::new());
            collect_object_fields(&spec, &mut fields, &mut defined);
            for field in fields {
                // Nested fields refer to a column by their first part
                let column = field.split(['.', '[']).next().unwrap_or(field);
                if columns.contains(field) || columns.contains(column) || defined.contains(field) {
                    continue;
                }
                let span = find_field(json, field).map_or(kind, |(b, e)| tag.span(body + b, body + e));
                warn(state, span, unknown_column_message("field", field, columns));
            }
        }
        self.vegalite = Some(spec);
    }

    fn read_board(&mut self, state: &mut AnalysisState, tag: &TagText, args: usize, kind: TextSpan) {
        if self.board.is_some() {
            warn(state, kind, "the statement already has a @board, this tag is ignored".into());
            return;
        }
        self.board = Some((read_args(state, tag, args, "board", BOARD_ARGS), kind));
    }

    /// Read the args of `@vis kpi`: the columns `value`, `x` and `base`, each a name of an output column, the `delta`,
    /// the `chart`, the `better` and the `format`
    fn read_kpi(&mut self, state: &mut AnalysisState, tag: &TagText, args: usize, columns: Option<&HashSet<String>>) {
        let [value, x, delta, chart, base, better, format] =
            read_arg_values(state, tag, args..tag.text.len(), "vis kpi", KPI_ARGS);
        let value = read_column(state, value, "vis kpi", "value", columns);
        let x = read_column(state, x, "vis kpi", "x", columns);
        let base = read_column(state, base, "vis kpi", "base", columns);
        // The base replaces the row of the delta
        let delta = match (&base, delta) {
            (Some(_), Some((_, span))) => {
                warn(state, span, "@vis kpi delta is ignored, base names the base of the change".into());
                None
            }
            (_, delta) => delta,
        };
        let delta = read_kpi_choice(state, delta, "delta", KpiDelta::ENUM_VALUES, KpiDelta::variant_name);
        let chart = read_kpi_choice(state, chart, "chart", KpiChart::ENUM_VALUES, KpiChart::variant_name);
        let better = read_kpi_choice(state, better, "better", KpiBetter::ENUM_VALUES, KpiBetter::variant_name);
        let format = read_kpi_format(state, format);
        self.kpi = Some(KpiSpec { value, x, delta, chart, base, better, format });
    }
}

/// Read an arg that names an output column, of `@vis kpi` or `@vis vegalite`. A name that is no output column is a
/// warning and kept, the result names it.
fn read_column(
    state: &mut AnalysisState,
    arg: Option<(ArgValue, TextSpan)>,
    kind: &str,
    key: &str,
    columns: Option<&HashSet<String>>,
) -> Option<String> {
    let (value, span) = arg?;
    match value {
        ArgValue::Name(name) => {
            if let Some(columns) = columns.filter(|columns| !columns.contains(&name)) {
                warn(state, span, unknown_column_message("column", &name, columns));
            }
            Some(name)
        }
        ArgValue::Missing => {
            warn(state, span, format!("@{kind} needs a column name after ="));
            None
        }
        ArgValue::String(_) | ArgValue::Number(_) => {
            warn(state, span, format!("@{kind} {key} takes a column name, a name with spaces in double quotes"));
            None
        }
        // The scanner reported it
        ArgValue::Invalid => None,
    }
}

/// The names of the values of a packed enum in lowercase, the values of the `delta` and the `chart` of `@vis kpi`
pub fn kpi_names<T: Copy>(values: &[T], name: fn(T) -> Option<&'static str>) -> Vec<String> {
    values.iter().map(|&value| name(value).unwrap_or_default().to_ascii_lowercase()).collect()
}

/// Read the `delta` or the `chart` of `@vis kpi`, a name of a value of its packed enum, the default when the arg is
/// missing or names no value
fn read_kpi_choice<T: Copy + Default>(
    state: &mut AnalysisState,
    arg: Option<(ArgValue, TextSpan)>,
    key: &str,
    values: &[T],
    name: fn(T) -> Option<&'static str>,
) -> T {
    // The scanner reported an invalid value
    let Some((value, span)) = arg.filter(|(value, _)| *value != ArgValue::Invalid) else { return T::default() };
    let names = kpi_names(values, name);
    let message = match value {
        ArgValue::Name(written) => match names.iter().position(|n| *n == written).and_then(|i| values.get(i)) {
            Some(&value) => return value,
            None => format!("unknown @vis kpi {key} \"{written}\", expected {}", names.join(", ")),
        },
        _ => format!("@vis kpi {key} takes {}", names.join(", ")),
    };
    warn(state, span, message);
    T::default()
}

/// Read the `format` of `@vis kpi`, a d3-format specifier in single quotes. A specifier that d3-format rejects is
/// ignored with a warning, the card shows compact numbers.
fn read_kpi_format(state: &mut AnalysisState, arg: Option<(ArgValue, TextSpan)>) -> Option<String> {
    let (value, span) = arg?;
    let message = match value {
        ArgValue::String(specifier) if is_d3_format_specifier(&specifier) && !specifier.is_empty() => {
            return Some(specifier)
        }
        ArgValue::String(specifier) if !specifier.is_empty() => {
            format!("invalid d3-format specifier '{specifier}' of @vis kpi format, the card shows compact numbers")
        }
        // The scanner reported it
        ArgValue::Invalid => return None,
        _ => "@vis kpi format takes a d3-format specifier in single quotes, e.g. '$,.2s' or '.1%'".into(),
    };
    warn(state, span, message);
    None
}

/// Is a text a specifier of d3-format, `[[fill]align][sign][symbol][0][width][,][.precision][~][type]`? The same
/// language as the regular expression of `formatSpecifier` of d3-format:
/// `^(?:(.)?([<>=^]))?([+\-( ])?([$#])?(0)?(\d+)?(,)?(\.\d+)?(~)?([a-z%])?$` with the flag `i`.
pub(crate) fn is_d3_format_specifier(specifier: &str) -> bool {
    let is_align = |c: char| matches!(c, '<' | '>' | '=' | '^');
    // The fill is any UTF-16 code unit but a line terminator, the `.` of JavaScript without the flag `u`
    let is_fill = |c: char| c.len_utf16() == 1 && !matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    let mut chars = specifier.chars();
    let (first, second) = (chars.next(), chars.next());
    // The regular expression tries a fill with an align first, then an align alone, then neither
    let after_fill = match (first, second) {
        (Some(fill), Some(align)) if is_fill(fill) && is_align(align) => Some(fill.len_utf8() + align.len_utf8()),
        _ => None,
    };
    let after_align = first.filter(|&c| is_align(c)).map(char::len_utf8);
    [after_fill, after_align, Some(0)]
        .into_iter()
        .flatten()
        .any(|at| specifier.get(at..).is_some_and(is_d3_format_rest))
}

/// The rest of a d3-format specifier after its fill and align: `[sign][symbol][0][width][,][.precision][~][type]`
fn is_d3_format_rest(rest: &str) -> bool {
    let mut rest = rest.as_bytes();
    let mut take = |accept: &dyn Fn(u8) -> bool| match rest.split_first() {
        Some((&c, tail)) if accept(c) => {
            rest = tail;
            true
        }
        _ => false,
    };
    take(&|c| matches!(c, b'+' | b'-' | b'(' | b' '));
    take(&|c| matches!(c, b'$' | b'#'));
    // The zero and the width are digits
    while take(&|c| c.is_ascii_digit()) {}
    take(&|c| c == b',');
    // The precision is a dot with at least one digit
    if take(&|c| c == b'.') {
        if !take(&|c| c.is_ascii_digit()) {
            return false;
        }
        while take(&|c| c.is_ascii_digit()) {}
    }
    take(&|c| c == b'~');
    take(&|c| c.is_ascii_alphabetic() || c == b'%');
    rest.is_empty()
}

/// The message of a name that is no output column of the statement, a `field` of Vega-Lite or a `column`
fn unknown_column_message(what: &str, name: &str, columns: &HashSet<String>) -> String {
    let mut listed: Vec<&str> = columns.iter().map(String::as_str).collect();
    listed.sort_unstable();
    let more = listed.len().saturating_sub(LISTED_COLUMNS);
    listed.truncate(LISTED_COLUMNS);
    let mut message = format!("unknown {what} \"{name}\", the statement has the columns {}", listed.join(", "));
    if more > 0 {
        message.push_str(&format!(" and {more} more"));
    }
    message
}

/// Read the `key=value` args of a `@board` or `@flow` tag, the integer value of every key of `keys`
fn read_args<const N: usize>(
    state: &mut AnalysisState,
    tag: &TagText,
    args: usize,
    kind: &str,
    keys: [&str; N],
) -> [Option<(i64, TextSpan)>; N] {
    let texts = read_arg_values(state, tag, args..tag.text.len(), kind, keys);
    let mut values = [None; N];
    for ((value, arg), key) in values.iter_mut().zip(texts).zip(keys) {
        let Some((arg, span)) = arg else { continue };
        match arg {
            ArgValue::Number(number) if number.parse::<i64>().is_ok() => {
                *value = number.parse().ok().map(|n| (n, span))
            }
            // The scanner reported it
            ArgValue::Invalid => {}
            _ => warn(state, span, format!("@{kind} {key} must be an integer")),
        }
    }
    values
}

/// Read the `key=value` args of a tag (see `vis_args`) in a range of its text, the value of every key of `keys` with the
/// span of its arg. The first arg of a key wins.
fn read_arg_values<const N: usize>(
    state: &mut AnalysisState,
    tag: &TagText,
    range: std::ops::Range<usize>,
    kind: &str,
    keys: [&str; N],
) -> [Option<(ArgValue, TextSpan)>; N] {
    let mut values = std::array::from_fn(|_| None);
    let args = range.start;
    let scanned = scan_args(tag.text.get(range).unwrap_or(""), kind);
    // The warnings in the order of the text
    let mut warnings: Vec<(usize, usize, String)> =
        scanned.problems.into_iter().map(|(r, m)| (r.start, r.end, m)).collect();
    for arg in scanned.args {
        let range = arg.range();
        let Some(slot) = keys.iter().position(|k| *k == arg.key) else {
            let expected = match keys.split_last() {
                Some((last, [])) => last.to_string(),
                Some((last, rest)) => format!("{} or {last}", rest.join(", ")),
                None => String::new(),
            };
            warnings.push((
                range.start,
                range.end,
                format!("unknown @{kind} arg \"{}\", expected {expected}", arg.key),
            ));
            continue;
        };
        if let Some(v) = values.get_mut(slot).filter(|v| v.is_none()) {
            *v = Some((arg.value, tag.span(args + range.start, args + range.end)));
        }
    }
    warnings.sort_by_key(|(begin, _, _)| *begin);
    for (begin, end, message) in warnings {
        warn(state, tag.span(args + begin, args + end), message);
    }
    values
}

/// Read a `@flow` tag, the placement of the script on the dataflow canvas: the position `x` and `y`, which come
/// together, and the size `width` and `height`, each on its own. A tag without a valid position or size is ignored.
fn read_flow(state: &mut AnalysisState, tag: &TagText, args: usize, kind: TextSpan, statement_id: u32) {
    if state.out.flow.is_some() {
        warn(state, kind, "the script already has a @flow, this tag is ignored".into());
        return;
    }
    let [x, y, width, height] = read_args(state, tag, args, "flow", FLOW_ARGS);
    let given = [x, y, width, height].iter().any(Option::is_some);
    let int = |state: &mut AnalysisState, value: Option<(i64, TextSpan)>, key: &str, min: i64| {
        let (value, span) = value?;
        match i32::try_from(value) {
            Ok(value) if i64::from(value) >= min => Some(value),
            Ok(_) => {
                warn(state, span, format!("@flow {key} must be positive"));
                None
            }
            Err(_) => {
                warn(state, span, format!("@flow {key} is out of range"));
                None
            }
        }
    };
    let (x_given, y_given) = (x.is_some(), y.is_some());
    let x = int(state, x, "x", i64::from(i32::MIN));
    let y = int(state, y, "y", i64::from(i32::MIN));
    let width = int(state, width, "width", 1);
    let height = int(state, height, "height", 1);
    let position = match (x, y) {
        (Some(x), Some(y)) => Some((x, y)),
        _ => {
            // A coordinate without the other one, the position is dropped
            if x_given != y_given {
                warn(state, kind, format!("@flow needs {}", if x_given { "y" } else { "x" }));
            }
            None
        }
    };
    if position.is_none() && width.is_none() && height.is_none() {
        if !given {
            warn(state, kind, "@flow needs x and y, a width or a height".into());
        }
        return;
    }
    state.out.flow = Some(FlowSpec { statement_id, position, width, height });
}

/// The location of a key of the top-level JSON object
fn find_key(json: &str, key: &str) -> Option<(usize, usize)> {
    let text = json.as_bytes();
    JsonScanner::new(text)
        .find(|t| t.depth == 1 && t.slot == Some(JsonSlot::Key) && t.string(text).as_deref() == Some(key))
        .map(|t| (t.begin, t.end))
}

/// Normalize the dashboard placement over the default of the card: coordinates are non-negative, the width is 1 to
/// 12, the height at least 1, and a board placement is moved left to fit the grid
fn normalize_board(state: &mut AnalysisState, mut spec: DashboardSpec, args: BoardArgs) -> DashboardSpec {
    let [row, column, width, height] = args;
    let grid = i64::from(GRID_COLUMNS);
    let mut column_was_clamped = false;
    if let Some((value, span)) = row {
        if value < 0 {
            warn_layout(state, span, "dashboard row must be non-negative and was removed");
        } else {
            spec.row = Some(value as i32);
        }
    }
    if let Some((value, span)) = column {
        if value < 0 {
            warn_layout(state, span, "dashboard column must be non-negative and was removed");
        } else {
            spec.column = Some(value.min(grid - 1) as i32);
            if value > grid - 1 {
                column_was_clamped = true;
                warn_layout(state, span, "dashboard column was clamped to 11");
            }
        }
    }
    if let Some((value, span)) = width {
        spec.width = value.clamp(1, grid) as i32;
        if !(1..=grid).contains(&value) {
            warn_layout(state, span, "dashboard width was clamped to the range 1..12");
        }
    }
    if let Some((value, span)) = height {
        spec.height = value.max(1).min(i32::MAX as i64) as i32;
        if value < 1 {
            warn_layout(state, span, "dashboard height was clamped to 1");
        }
    }
    if let (Some(c), Some((_, span))) = (spec.column, column) {
        if c + spec.width > GRID_COLUMNS {
            spec.column = Some(GRID_COLUMNS - spec.width);
            if !column_was_clamped {
                warn_layout(state, span, "dashboard column was moved so column + width does not exceed 12");
            }
        }
    }
    spec
}

/// The renderers for a message, `vegalite, markdown, kpi or table`
fn renderer_names() -> String {
    match RENDERERS.split_last() {
        Some((last, rest)) => format!("{} or {last}", rest.join(", ")),
        None => String::new(),
    }
}

/// Does a statement produce rows to visualize?
fn is_query(statement_type: StatementType) -> bool {
    matches!(statement_type, StatementType::SELECT)
}

/// The tags of the visualization of a statement
const VIS_FAMILY: &[&str] = &[VIS_TAG, BOARD_TAG, FLOW_TAG];

/// The tags of some names among the description comments of a statement, with their names
pub(super) fn statement_tags<'p>(
    parsed: &'p dashql_parser::parser::ParsedScript,
    description: &dashql_parser::parser::StatementDescription,
    names: &'static [&'static str],
) -> impl Iterator<Item = (&'p CommentBlock, &'p str)> {
    let script = parsed.scanned.text.as_str();
    let begin = description.description_blocks_begin as usize;
    parsed
        .comment_blocks
        .blocks
        .get(begin..begin + description.description_blocks_count as usize)
        .unwrap_or_default()
        .iter()
        .filter(|b| b.block_type == CommentBlockType::DASHQL_TAG)
        .map(move |b| (b, script.get(b.tag_span.offset as usize..b.tag_span.end() as usize).unwrap_or("")))
        .filter(move |(_, name)| names.contains(name))
}

/// The kind of a `@vis` tag, the first word of its content
fn tag_kind<'p>(parsed: &'p dashql_parser::parser::ParsedScript, block: &CommentBlock) -> &'p str {
    let script = parsed.scanned.text.as_str();
    let Some(line) = parsed.comment_blocks.lines.get(block.lines_begin as usize).filter(|_| block.lines_count > 0)
    else {
        return "";
    };
    let text = script.get(line.offset as usize..line.end() as usize).unwrap_or("");
    let (begin, end, _) = split_word(text, 0);
    text.get(begin..end).unwrap_or("")
}

/// Does a statement have a `@vis` tag that names a renderer? The compiler visualizes such a query. The board
/// placement and the flow position are no visualization, a query with only a `@board` is a collapsed card.
pub fn has_vis_tags(parsed: &dashql_parser::parser::ParsedScript, statement_id: usize) -> bool {
    let descriptions = &parsed.descriptions;
    descriptions.get(statement_id).is_some_and(|d| {
        statement_tags(parsed, d, &[VIS_TAG])
            .any(|(block, _)| vis_family_tag(VIS_TAG, tag_kind(parsed, block)) == Some(VIS_TAG))
    })
}

/// The output column names of an analyzed statement, for the completion of fields
pub fn statement_output_columns(analyzed: &AnalyzedScript, statement_id: usize) -> Vec<std::sync::Arc<str>> {
    let Some(statement) = analyzed.parsed.statements.get(statement_id) else { return Vec::new() };
    let Some(&scope) = analyzed.name_scopes_by_root_node.get(&statement.root) else { return Vec::new() };
    let Some(mut scope) = analyzed.scope(scope) else { return Vec::new() };
    // Set operations expose the columns of their left input
    if let (true, Some(left)) =
        (scope.output_columns.is_empty(), scope.child_scopes.first().and_then(|&c| analyzed.scope(c)))
    {
        scope = left;
    }
    scope.output_names()
}

/// The caption of the card of a script, from the description of its last statement, the statement that the card shows
/// (see `AnalyzedScript::board`): the first line of its first ordinary comment that is not empty is the title, the
/// lines after it up to an empty line or the end of the comment the subtitle, joined with spaces. A malformed tag that
/// was read as an ordinary comment, e.g. an `@end` without a region, is no title.
fn read_caption(parsed: &dashql_parser::parser::ParsedScript) -> Option<CardCaption> {
    let statement_id = parsed.statements.len().checked_sub(1)?;
    let description = parsed.descriptions.get(statement_id)?;
    let begin = description.description_blocks_begin as usize;
    let blocks = &parsed.comment_blocks;
    let text = parsed.scanned.text.as_bytes();
    blocks
        .blocks
        .get(begin..begin + description.description_blocks_count as usize)?
        .iter()
        .filter(|block| block.block_type != CommentBlockType::DASHQL_TAG)
        .find_map(|block| {
            let preamble = Annotation::from_blocks(text, blocks, std::iter::once(block)).preamble;
            let mut lines =
                preamble.iter().map(|line| line.trim()).skip_while(|line| line.is_empty() || starts_with_tag(line));
            let title = lines.next()?.to_string();
            let subtitle: Vec<&str> = lines.take_while(|line| !line.is_empty()).collect();
            Some(CardCaption {
                statement_id: statement_id as u32,
                title,
                subtitle: (!subtitle.is_empty()).then(|| subtitle.join(" ")),
            })
        })
}

/// Build the visualization specs of the statements with `@vis` tags
pub(super) fn analyze(state: &mut AnalysisState) {
    let parsed = state.parsed;
    state.out.caption = read_caption(parsed);
    let script = parsed.scanned.text.as_str();
    let blocks = &parsed.comment_blocks;
    let descriptions = &parsed.descriptions;
    for (statement_id, statement) in parsed.statements.iter().enumerate() {
        let Some(description) = descriptions.get(statement_id) else { continue };
        let tags: Vec<(&CommentBlock, &str)> = statement_tags(parsed, description, VIS_FAMILY).collect();
        if tags.is_empty() {
            continue;
        }
        // Any statement places its script on the dataflow canvas, only queries are visualized
        let query = is_query(statement.statement_type);
        let columns = if query { statement_columns(state, statement.root) } else { None };
        let mut out = StatementTags::default();
        for (block, name) in tags {
            let Some(lines) =
                blocks.lines.get(block.lines_begin as usize..(block.lines_begin + block.lines_count) as usize)
            else {
                continue;
            };
            let tag = TagText::new(script, lines, block.text_span);
            // `@board` and `@flow` take their args right away, `@vis` starts with its kind
            let (kind, kind_span, kind_end, rest) = if name == VIS_TAG {
                let (kind_begin, kind_end, rest) = split_word(&tag.text, 0);
                let kind = tag.text.get(kind_begin..kind_end).unwrap_or("");
                (kind, if kind.is_empty() { block.tag_span } else { tag.span(kind_begin, kind_end) }, kind_end, rest)
            } else {
                (name, block.tag_span, 0, 0)
            };
            let body = tag.text.get(rest..).unwrap_or("").trim();
            // `@vis board` and `@vis flow` of older scripts belong to the capabilities of `@board` and `@flow`
            let capability = vis_family_tag(name, kind).unwrap_or(VIS_TAG);
            // The older forms flag their kind, `flow` of `@vis flow`
            let span = if capability == VIS_TAG { block.tag_span } else { kind_span };
            if !super::capabilities::tag_enabled(state, capability, span) {
                continue;
            }
            // Any statement is placed on the canvas and on the board, only queries are visualized
            if capability == FLOW_TAG {
                read_flow(state, &tag, rest, kind_span, statement_id as u32);
                continue;
            }
            if capability == BOARD_TAG {
                out.read_board(state, &tag, rest, kind_span);
                continue;
            }
            if !query {
                // Only a SELECT is visualized, not the rows of RETURNING, EXPLAIN or CALL
                warn(state, block.tag_span, "@vis visualizes a query, this statement is no SELECT".into());
                continue;
            }
            match kind {
                "vegalite" => {
                    if out.set_renderer(state, "vegalite", kind_span) {
                        out.read_vegalite(state, &tag, kind_end, kind_span, columns.as_ref());
                    }
                }
                "markdown" => {
                    if out.set_renderer(state, "markdown", kind_span) {
                        if body.is_empty() {
                            warn(state, kind_span, "@vis markdown needs a row template".into());
                        }
                        out.markdown = Some(tag.text.get(rest..).unwrap_or("").to_string());
                    }
                }
                "kpi" => {
                    if out.set_renderer(state, "kpi", kind_span) {
                        out.read_kpi(state, &tag, rest, columns.as_ref());
                    }
                }
                "table" => {
                    if out.set_renderer(state, "table", kind_span) && !body.is_empty() {
                        warn(
                            state,
                            tag.span(rest, tag.text.len()),
                            "@vis table takes no args, they are ignored".into(),
                        );
                    }
                }
                "" => warn(state, block.tag_span, format!("@vis needs a kind: {}", renderer_names())),
                _ => warn(state, kind_span, format!("unknown @vis kind \"{kind}\", expected {}", renderer_names())),
            }
        }
        // A KPI card is small unless its placement sizes it
        let mut dashboard = DashboardSpec::default();
        if matches!(out.renderer, Some(("kpi", _))) {
            dashboard.width = DashboardSpec::KPI_WIDTH;
            dashboard.height = DashboardSpec::KPI_HEIGHT;
        }
        let board = out.board.map(|(args, _)| normalize_board(state, dashboard.clone(), args));
        // The board places the script by its last statement, a statement without a renderer is a collapsed card
        if statement_id + 1 == parsed.statements.len() {
            if let Some(dashboard) = &board {
                state.out.board = Some(BoardSpec { statement_id: statement_id as u32, dashboard: dashboard.clone() });
            }
        }
        if !query {
            continue;
        }
        let Some((renderer, _)) = out.renderer else {
            continue;
        };
        // A renderer without a valid body was a warning, the statement stays a plain query
        let markdown_is_empty = out.markdown.as_deref().is_none_or(|m| m.trim().is_empty());
        if (renderer == "vegalite" && out.vegalite.is_none()) || (renderer == "markdown" && markdown_is_empty) {
            continue;
        }
        state.out.visualization_specs.push(VisualizationSpec {
            ast_node_id: statement.root,
            ast_statement_id: Some(statement_id as u32),
            renderer: Some(renderer.to_string()),
            dashboard: board.unwrap_or(dashboard),
            markdown: out.markdown.map(|row_template| MarkdownSpec { row_template }),
            vegalite: out.vegalite,
            highlight: out.highlight,
            kpi: out.kpi,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::is_d3_format_specifier;

    #[test]
    fn reads_the_specifiers_of_d3_format() {
        for specifier in
            ["$,.3~s", ".1%", ",d", "~s", "+.2f", "0>8.2f", "*^10", "<", "x<", "<<", "(,.0f", "05d", ".0", "S"]
        {
            assert!(is_d3_format_specifier(specifier), "{specifier}");
        }
        for specifier in ["5,6", ".", ".f", "sd", "$$", "%%", "\n>", "1.2.3", "€,.2f", "abc"] {
            assert!(!is_d3_format_specifier(specifier), "{specifier}");
        }
    }
}
