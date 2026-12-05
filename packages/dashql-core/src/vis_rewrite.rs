//! Rewrite the visualization tags of a query: set, replace or remove its renderer (`@vis`) and its board
//! placement (`@board`), and the flow position of a script (`@flow`).
//!
//! The tags are edited in the annotation of the query (see `annotation`), so an edit leaves the annotation
//! consolidated in one comment. The edited tag is printed anew, the other tags keep their content. A new
//! renderer goes before the other `@vis` tags, a new board placement after the renderer or, without one, where a
//! renderer would go. Any statement can be placed on the board, only queries have a renderer. The tags of older
//! scripts, `@vis board`, `@vis card` and `@vis flow`, are replaced by `@board` and `@flow`. A statement that gains
//! or loses its renderer loses its board placement, the card moves to another section of the board. `/*` and `*/` in
//! the strings of a Vega-Lite spec are escaped, they would nest or end the comment.

use crate::analyzer::{vis_family_tag, BOARD_TAG, FLOW_TAG, GRID_COLUMNS, RENDERERS, VIS_TAG};
use crate::annotation::{Annotation, AnnotationTag};
use crate::error::{Error, Result};
use dashql_buffers::parser::StatementType;
use dashql_buffers::status::StatusCode;
use dashql_parser::parser::ParsedScript;
use dashql_parser::span::TextSpan;
use serde_json::{Map, Value};

/// The width of the JSON in `@vis vegalite` tags: 80 columns behind a comment prefix of 3 characters
pub(crate) const VIS_JSON_WIDTH: usize = 77;

/// The renderer of a visualization
#[derive(Clone, Debug, PartialEq)]
pub enum VisRenderer {
    /// A Vega-Lite spec without `data`, after its `key=value` args (see `vis_args`), e.g. the column of its emphasis,
    /// separated by single spaces
    VegaLite { args: String, spec: Map<String, Value> },
    /// A Markdown row template
    Markdown(String),
    /// A KPI card with its `key=value` args (see `vis_args`), separated by single spaces
    Kpi(String),
    /// The result table
    Table,
}

impl VisRenderer {
    /// Read a renderer from its kind and its body, the body of `vegalite` is a JSON object after its args
    pub fn from_parts(kind: &str, body: &str) -> Result<Self> {
        match kind {
            "vegalite" => {
                let (args, json) = crate::vis_args::split_vegalite_args(body);
                let args = normalize_args(args, "vis vegalite")?;
                match serde_json::from_str(json) {
                    Ok(Value::Object(spec)) => Ok(VisRenderer::VegaLite { args, spec }),
                    Ok(_) => Err(Error::invalid_argument("the Vega-Lite spec must be a JSON object")),
                    Err(e) => Err(Error::invalid_argument(format!("invalid Vega-Lite JSON: {e}"))),
                }
            }
            "markdown" if body.trim().is_empty() => {
                Err(Error::invalid_argument("a Markdown template must not be empty"))
            }
            "markdown" => Ok(VisRenderer::Markdown(body.to_string())),
            // The args stay on the line of the tag
            "kpi" => Ok(VisRenderer::Kpi(normalize_args(body, "vis kpi")?)),
            "table" => Ok(VisRenderer::Table),
            _ => Err(Error::invalid_argument(format!("unknown @vis renderer \"{kind}\""))),
        }
    }

    /// The `@vis` tag of the renderer
    pub fn tag(&self) -> AnnotationTag {
        let lines = match self {
            VisRenderer::VegaLite { args, spec } => {
                vegalite_tag_lines(args, &Value::Object(spec.clone()), VIS_JSON_WIDTH)
            }
            VisRenderer::Markdown(template) => {
                std::iter::once("markdown".to_string()).chain(template.trim_end().lines().map(str::to_string)).collect()
            }
            VisRenderer::Kpi(args) => vec![tag_header("kpi", args)],
            VisRenderer::Table => vec!["table".to_string()],
        };
        AnnotationTag::new(VIS_TAG, lines)
    }
}

/// The line of a tag with its kind: the kind, then its args if it has any
pub(crate) fn tag_header(kind: &str, args: &str) -> String {
    if args.is_empty() {
        kind.to_string()
    } else {
        format!("{kind} {args}")
    }
}

/// The lines of a `@vis vegalite` tag: the kind with its args, then the spec as compact JSON of a width. `/*` and `*/`
/// can only be part of JSON strings, escapes split them without changing the value: `/*` would nest and `*/` would end
/// a block comment.
pub(crate) fn vegalite_tag_lines(args: &str, spec: &Value, width: usize) -> Vec<String> {
    let json = crate::compact_json::to_string_compact(spec, width);
    let json = json.replace("/*", "/\\u002a").replace("*/", "*\\/");
    std::iter::once(tag_header("vegalite", args)).chain(json.lines().map(str::to_string)).collect()
}

/// The `key=value` args of a tag separated by single spaces, the first problem of the args is the error
fn normalize_args(text: &str, kind: &str) -> Result<String> {
    crate::vis_args::normalize_args(text, kind).map_err(|problems| {
        let message = problems.into_iter().next().map_or_else(|| format!("invalid @{kind} args"), |(_, m)| m);
        Error::invalid_argument(message)
    })
}

/// The args of a `@vis vegalite` tag, separated by single spaces, None for another tag or args with problems
fn vegalite_args(tag: &AnnotationTag) -> Option<String> {
    let first = tag.lines.first().filter(|_| is_vis(tag) && tag.kind() == "vegalite")?.trim_start();
    let (args, _) = crate::vis_args::split_vegalite_args(first.get("vegalite".len()..)?);
    crate::vis_args::normalize_args(args, "").ok()
}

/// The dashboard placement of a visualization
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VisBoard {
    /// The grid row, None for automatic placement
    pub row: Option<i32>,
    /// The grid column, None for automatic placement
    pub column: Option<i32>,
    /// The width in grid columns
    pub width: i32,
    /// The height in grid rows
    pub height: i32,
}

impl VisBoard {
    /// The `@board` tag. Negative rows are dropped, the width is limited to the grid, the column to the
    /// free space.
    pub fn tag(&self) -> AnnotationTag {
        let width = self.width.clamp(1, GRID_COLUMNS);
        let mut args = Vec::new();
        if let Some(row) = self.row.filter(|&r| r >= 0) {
            args.push(format!("row={row}"));
        }
        if let Some(column) = self.column {
            args.push(format!("column={}", column.clamp(0, GRID_COLUMNS - width)));
        }
        args.push(format!("width={width} height={}", self.height.max(1)));
        AnnotationTag::new(BOARD_TAG, vec![args.join(" ")])
    }
}

/// The placement of a script on the dataflow canvas: a position, a size, or both
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct VisFlow {
    /// The x and y coordinates of the top left corner, None places the box automatically
    pub position: Option<(i32, i32)>,
    /// The width of the box, None for the default width
    pub width: Option<i32>,
    /// The height of the chart of the box, None for the default height
    pub height: Option<i32>,
}

impl VisFlow {
    /// The `@flow` tag, sizes are at least 1
    pub fn tag(&self) -> AnnotationTag {
        let mut args = Vec::new();
        if let Some((x, y)) = self.position {
            args.push(format!("x={x} y={y}"));
        }
        if let Some(width) = self.width {
            args.push(format!("width={}", width.max(1)));
        }
        if let Some(height) = self.height {
            args.push(format!("height={}", height.max(1)));
        }
        AnnotationTag::new(FLOW_TAG, vec![args.join(" ")])
    }
}

/// Is a tag a `@vis` tag?
fn is_vis(tag: &AnnotationTag) -> bool {
    tag.name == VIS_TAG
}

/// Is a tag a tag of the visualization: `@vis`, `@board` or `@flow`?
pub(crate) fn is_vis_family(tag: &AnnotationTag) -> bool {
    matches!(tag.name.as_str(), VIS_TAG | BOARD_TAG | FLOW_TAG)
}

/// Is a tag the renderer of a visualization?
fn is_renderer(tag: &AnnotationTag) -> bool {
    is_vis(tag) && RENDERERS.contains(&tag.kind())
}

/// Is a tag the dashboard placement of a visualization, `@board` or the `@vis board` of older scripts?
fn is_board(tag: &AnnotationTag) -> bool {
    vis_family_tag(&tag.name, tag.kind()) == Some(BOARD_TAG)
}

/// Is a tag the flow position of a script, `@flow` or the `@vis flow` of older scripts?
fn is_flow(tag: &AnnotationTag) -> bool {
    vis_family_tag(&tag.name, tag.kind()) == Some(FLOW_TAG)
}

/// Rewrite the annotation of a query
fn rewrite_query(
    text: &str,
    parsed: &ParsedScript,
    statement_id: usize,
    edit: impl FnOnce(&mut Annotation) -> Result<Option<usize>>,
) -> Result<(String, Option<TextSpan>)> {
    if !parsed.errors.is_empty() {
        return Err(Error::status(StatusCode::SCRIPT_NOT_PARSED));
    }
    let statement = parsed.statements.get(statement_id).ok_or_else(|| Error::invalid_argument("unknown statement"))?;
    if statement.statement_type != StatementType::SELECT {
        return Err(Error::invalid_argument("@vis visualizes a query"));
    }
    crate::annotation::rewrite(text, parsed, statement_id, edit)
}

/// Set or remove the renderer of a query. Adding the first renderer or removing the last one also removes the board
/// placement. Returns the new text and the span of the written tag.
pub(crate) fn rewrite_vis_renderer_tag(
    text: &str,
    parsed: &ParsedScript,
    statement_id: usize,
    renderer: Option<&VisRenderer>,
) -> Result<(String, Option<TextSpan>)> {
    rewrite_query(text, parsed, statement_id, |annotation| {
        let tags = &mut annotation.tags;
        // A statement that gains or loses its renderer moves between the sections of the board, its placement in the
        // section it leaves means nothing in the other one. The placement is dropped, the card flows into the free
        // space of its new section.
        if renderer.is_some() != tags.iter().any(is_renderer) {
            tags.retain(|tag| !is_board(tag));
        }
        Ok(match (renderer, tags.iter().position(is_renderer)) {
            (Some(renderer), Some(i)) => {
                if let Some(tag) = tags.get_mut(i) {
                    // A new chart without args keeps the args of the chart it replaces, e.g. its emphasis
                    let kept = match (renderer, vegalite_args(tag)) {
                        (VisRenderer::VegaLite { args, spec }, Some(kept)) if args.is_empty() && !kept.is_empty() => {
                            Some(VisRenderer::VegaLite { args: kept, spec: spec.clone() })
                        }
                        _ => None,
                    };
                    *tag = kept.as_ref().unwrap_or(renderer).tag();
                }
                Some(i)
            }
            (Some(renderer), None) => {
                let i = tags.iter().position(is_vis_family).unwrap_or(tags.len());
                tags.insert(i, renderer.tag());
                Some(i)
            }
            (None, Some(i)) => {
                tags.remove(i);
                None
            }
            (None, None) => None,
        })
    })
}

/// Set or remove the renderer of a query
pub fn rewrite_vis_renderer(
    text: &str,
    parsed: &ParsedScript,
    statement_id: usize,
    renderer: Option<&VisRenderer>,
) -> Result<String> {
    Ok(rewrite_vis_renderer_tag(text, parsed, statement_id, renderer)?.0)
}

/// Set or remove the board placement of a statement. Any statement is placed, a statement without a renderer is a
/// collapsed card on the board.
pub fn rewrite_vis_board(
    text: &str,
    parsed: &ParsedScript,
    statement_id: usize,
    board: Option<&VisBoard>,
) -> Result<String> {
    let (text, _) = crate::annotation::rewrite(text, parsed, statement_id, |annotation| {
        let tags = &mut annotation.tags;
        Ok(match (board, tags.iter().position(is_board)) {
            (Some(board), Some(i)) => {
                if let Some(tag) = tags.get_mut(i) {
                    *tag = board.tag();
                }
                Some(i)
            }
            (Some(board), None) => {
                // After the renderer, or where a renderer would go
                let i = match tags.iter().position(is_renderer) {
                    Some(renderer) => renderer + 1,
                    None => tags.iter().position(is_vis_family).unwrap_or(tags.len()),
                };
                tags.insert(i, board.tag());
                Some(i)
            }
            (None, Some(i)) => {
                tags.remove(i);
                None
            }
            (None, None) => None,
        })
    })?;
    Ok(text)
}

/// Set or remove the flow position of a script. The position is a tag of any statement: the first `@flow` tag in
/// statement order is replaced where it is, the others are removed, and a new one goes after the visualization tags of
/// the terminal statement. Removing the position removes every `@flow` tag.
pub fn rewrite_vis_flow(text: &str, parsed: &ParsedScript, flow: Option<&VisFlow>) -> Result<String> {
    let insert_at = |tags: &[AnnotationTag]| tags.iter().rposition(is_vis_family).map_or(tags.len(), |i| i + 1);
    crate::annotation::rewrite_script_tag(text, parsed, is_flow, flow.map(VisFlow::tag), None, insert_at)
}
