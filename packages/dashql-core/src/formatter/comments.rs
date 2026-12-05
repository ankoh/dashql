//! Comment output of the formatter.
//!
//! Comments work on the bytes of the text. Wrapping measures them in chars, like the renderer, and
//! splits long words between chars.

use super::{is_leaf, FmtReg, Formatter};
use crate::analyzer::{vis_family_tag, BOARD_TAG, FLOW_TAG, VIS_TAG};
use crate::annotation::{Annotation, AnnotationTag, ANNOTATION_GUTTER};
use crate::vis_rewrite::{tag_header, vegalite_tag_lines};
use dashql_parser::comment_blocks::{
    group_comment_bytes, is_comment_tag, CommentBlockType, COMMENT_TAG_END, COMMENT_TAG_PREFIX,
};
use dashql_parser::parser::context::resolve_text_span;
use dashql_parser::span::TextSpan;

/// A space, tab, line break, vertical tab, form feed or carriage return
pub(super) fn is_space(ch: u8) -> bool {
    matches!(ch, b' ' | b'\t' | b'\n' | 0x0b | 0x0c | b'\r')
}

fn is_whitespace(text: &[u8]) -> bool {
    text.iter().all(|&ch| is_space(ch))
}

fn trim_whitespace(mut text: &[u8]) -> &[u8] {
    while let [first, rest @ ..] = text {
        if !is_space(*first) {
            break;
        }
        text = rest;
    }
    while let [rest @ .., last] = text {
        if !is_space(*last) {
            break;
        }
        text = rest;
    }
    text
}

/// `length` bytes from `offset` on, clamped to the text
fn substr(text: &[u8], offset: usize, length: usize) -> &[u8] {
    let rest = text.get(offset..).unwrap_or_default();
    rest.get(..length).unwrap_or(rest)
}

fn comment_text<'a>(input: &'a [u8], comment: &TextSpan) -> &'a [u8] {
    substr(input, comment.offset as usize, comment.length as usize)
}

/// The offset of the first of the chars
fn find_first_of(text: &[u8], chars: &[u8]) -> Option<usize> {
    text.iter().position(|ch| chars.contains(ch))
}

fn find_subslice(text: &[u8], needle: &[u8]) -> Option<usize> {
    text.windows(needle.len()).position(|w| w == needle)
}

/// The width of a text in chars, the bytes that start a UTF-8 character
fn char_width(text: &[u8]) -> usize {
    text.iter().filter(|&&ch| ch & 0xC0 != 0x80).count()
}

/// The byte offset of the char `n` chars into a text, or its length
fn char_offset(text: &[u8], n: usize) -> usize {
    text.iter().enumerate().filter(|(_, &ch)| ch & 0xC0 != 0x80).nth(n).map_or(text.len(), |(i, _)| i)
}

fn count_line_breaks(text: &[u8]) -> usize {
    text.iter().filter(|&&ch| ch == b'\n').count()
}

/// End the line of the output unless the output is empty or ends with a line break
pub(super) fn start_line(output: &mut Vec<u8>) {
    if output.last().is_some_and(|&c| c != b'\n') {
        output.push(b'\n');
    }
}

fn append_comment_line(output: &mut Vec<u8>, text: &[u8], max_width: usize) {
    start_line(output);
    output.extend_from_slice(b"--");
    if text.is_empty() {
        return;
    }
    if max_width >= 4 {
        output.push(b' ');
    }
    output.extend_from_slice(text);
}

fn append_wrapped_comment_paragraph(output: &mut Vec<u8>, words: &[&[u8]], max_width: usize) {
    if words.is_empty() {
        append_comment_line(output, &[], max_width);
        return;
    }

    let prefix_width = if max_width >= 4 { 3 } else { 2 };
    let content_width = if max_width > prefix_width { max_width - prefix_width } else { 1 };
    let mut line: Vec<u8> = Vec::new();
    for word in words {
        // A line that starts with `@` may start a tag, a word with it stays on the line before even if it overflows
        if word.first() == Some(&b'@') && !line.is_empty() {
            line.push(b' ');
            line.extend_from_slice(word);
            continue;
        }
        let mut rest: &[u8] = word;
        while !rest.is_empty() {
            let remaining = char_width(rest);
            let line_width = char_width(&line);
            if !line.is_empty() && line_width + 1 + remaining > content_width {
                append_comment_line(output, &line, max_width);
                line.clear();
                continue;
            }

            let separator = if line.is_empty() { 0 } else { 1 };
            if remaining <= content_width - line_width - separator {
                if !line.is_empty() {
                    line.push(b' ');
                }
                line.extend_from_slice(rest);
                rest = &[];
            } else {
                let available = content_width - line_width - separator;
                if !line.is_empty() {
                    line.push(b' ');
                }
                // `available` chars are fewer than the rest, the rest of a split word does not start with `@`
                let mut available = available;
                while available > 1 && rest.get(char_offset(rest, available)) == Some(&b'@') {
                    available -= 1;
                }
                while rest.get(char_offset(rest, available)) == Some(&b'@') {
                    available += 1;
                }
                let (head, tail) = rest.split_at_checked(char_offset(rest, available)).unwrap_or((rest, &[]));
                line.extend_from_slice(head);
                rest = tail;
                append_comment_line(output, &line, max_width);
                line.clear();
            }
        }
    }
    if !line.is_empty() {
        append_comment_line(output, &line, max_width);
    }
}

fn append_wrapped_line_comments(output: &mut Vec<u8>, input: &[u8], comments: &[TextSpan], max_width: usize) {
    let mut normalized_lines: Vec<&[u8]> = Vec::new();
    for comment in comments {
        let mut text = comment_text(input, comment);
        if let Some(rest) = text.strip_prefix(b"--") {
            text = rest;
        }
        loop {
            let line_end = find_first_of(text, b"\r\n");
            let (line, rest) = text.split_at_checked(line_end.unwrap_or(text.len())).unwrap_or((text, &[]));
            normalized_lines.push(trim_whitespace(line));
            if line_end.is_none() {
                break;
            }
            // `rest` starts with the line break, `\r\n` is one
            text = match rest {
                [b'\r', b'\n', tail @ ..] | [_, tail @ ..] => tail,
                [] => rest,
            };
        }
    }

    let first = normalized_lines.iter().position(|l| !l.is_empty()).unwrap_or(normalized_lines.len());
    normalized_lines.drain(..first);
    while normalized_lines.last().is_some_and(|l| l.is_empty()) {
        normalized_lines.pop();
    }

    if normalized_lines.is_empty() {
        append_comment_line(output, &[], max_width);
        return;
    }

    let mut words: Vec<&[u8]> = Vec::new();
    for line in normalized_lines {
        if line.is_empty() {
            if !words.is_empty() {
                append_wrapped_comment_paragraph(output, &words, max_width);
                words.clear();
            }
            append_comment_line(output, &[], max_width);
            continue;
        }

        let mut remaining = line;
        while !remaining.is_empty() {
            let word_end = find_first_of(remaining, b" \t\r\n\x0c");
            let (word, rest) =
                remaining.split_at_checked(word_end.unwrap_or(remaining.len())).unwrap_or((remaining, &[]));
            if !word.is_empty() {
                words.push(word);
            }
            if word_end.is_none() {
                break;
            }
            // `rest` starts with the separator
            remaining = trim_whitespace(rest.get(1..).unwrap_or_default());
        }
    }
    if !words.is_empty() {
        append_wrapped_comment_paragraph(output, &words, max_width);
    }
}

/// The tag name of a `-- @<tag>` line comment and whether the tag is alone on its line
struct CommentTag<'a> {
    /// The tag name after `@`
    name: &'a [u8],
    /// Is the tag the only text after the comment marker?
    alone: bool,
}

fn read_comment_tag<'a>(input: &'a [u8], comment: &TextSpan) -> Option<CommentTag<'a>> {
    let text = comment_text(input, comment);
    let text = trim_whitespace(text.strip_prefix(b"--")?);
    let text = text.strip_prefix(COMMENT_TAG_PREFIX.as_bytes())?;
    let name_end = find_first_of(text, b" \t\r\n\x0c").unwrap_or(text.len());
    let (name, rest) = text.split_at_checked(name_end).unwrap_or((text, &[]));
    if !is_comment_tag(name) {
        return None;
    }
    let alone = trim_whitespace(rest).is_empty();
    Some(CommentTag { name, alone })
}

/// Split a line at its first whitespace, the rest is trimmed
fn split_word(line: &str) -> (&str, &str) {
    let end = line.find([' ', '\t', '\r', '\x0c', '\x0b']).unwrap_or(line.len());
    line.split_at_checked(end).map_or((line, ""), |(word, rest)| (word, rest.trim()))
}

/// The canonical content lines of a `@vis` tag, the first line is the text on the line of the tag.
/// `max_width` is the width of the comment lines.
fn vis_tag_lines(lines: &[String], max_width: usize) -> Vec<String> {
    let Some((header, body)) = lines.split_first() else { return Vec::new() };
    let (kind, rest) = split_word(header);
    match kind {
        "vegalite" => {
            // The args stay on the line of the tag, separated by single spaces. The JSON is printed compactly with the
            // key order kept on the lines after it, malformed JSON and args with problems stay as written.
            let (args, first) = crate::vis_args::split_vegalite_args(rest);
            let json = std::iter::once(first).chain(body.iter().map(String::as_str)).collect::<Vec<_>>().join("\n");
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&json) else { return lines.to_vec() };
            let Ok(args) = crate::vis_args::normalize_args(args, "") else { return lines.to_vec() };
            vegalite_tag_lines(&args, &value, max_width.saturating_sub(ANNOTATION_GUTTER.len()))
        }
        "table" | "kpi" => {
            // Args are separated by single spaces, args with problems stay as written
            let args = crate::vis_args::normalize_args(rest, "").unwrap_or_else(|_| rest.to_string());
            std::iter::once(tag_header(kind, &args)).chain(body.iter().cloned()).collect()
        }
        _ => lines.to_vec(),
    }
}

/// The canonical content lines of a `@board` or `@flow` tag: its args, separated by single spaces, args with problems
/// stay as written
fn args_tag_lines(lines: &[String]) -> Vec<String> {
    let Some((header, body)) = lines.split_first() else { return Vec::new() };
    let args = crate::vis_args::normalize_args(header, "").unwrap_or_else(|_| header.trim().to_string());
    std::iter::once(args).chain(body.iter().cloned()).collect()
}

/// The `@board` or `@flow` tag of the `@vis board`, `@vis card` or `@vis flow` of an older script, with its args
fn legacy_layout_tag(tag: &AnnotationTag) -> Option<AnnotationTag> {
    if tag.name != VIS_TAG {
        return None;
    }
    let name = vis_family_tag(VIS_TAG, tag.kind()).filter(|&name| name != VIS_TAG)?;
    let (_, args) = split_word(tag.lines.first().map(String::as_str).unwrap_or("").trim_start());
    let lines = std::iter::once(args.to_string()).chain(tag.lines.iter().skip(1).cloned()).collect();
    Some(AnnotationTag::new(name, lines))
}

/// Print comments that hold tags as one canonical tagged comment, like an annotation (see `annotation`):
/// the tags keep their order, `@vis`, `@board` and `@flow` tags are normalized and the `@vis board` and `@vis flow` of
/// older scripts become `@board` and `@flow`, the ordinary comments and the text before the first tag of a block
/// comment go in front of them. Returns None if the comments stay as written: without a tag, with malformed tags,
/// or with text that would end or nest a block comment.
fn print_tagged_comment(input: &[u8], comments: &[TextSpan], max_width: usize) -> Option<Vec<u8>> {
    let blocks = group_comment_bytes(input, comments);
    if !blocks.warnings.is_empty() || !blocks.blocks.iter().any(|b| b.block_type == CommentBlockType::DASHQL_TAG) {
        return None;
    }
    let mut annotation = Annotation::from_blocks(input, &blocks, blocks.blocks.iter());
    for tag in annotation.tags.iter_mut() {
        // Older scripts place visualizations with `@vis board` and scripts with `@vis flow`
        if let Some(layout) = legacy_layout_tag(tag) {
            *tag = layout;
        }
        match tag.name.as_str() {
            VIS_TAG => tag.lines = vis_tag_lines(&tag.lines, max_width),
            BOARD_TAG | FLOW_TAG => tag.lines = args_tag_lines(&tag.lines),
            _ => {}
        }
    }
    annotation.print("").ok().map(|(comment, _)| comment.into_bytes())
}

/// Is a comment a block comment?
fn is_block_comment(input: &[u8], comment: &TextSpan) -> bool {
    comment_text(input, comment).starts_with(b"/*")
}

/// Does a block comment hold a tag?
fn block_comment_has_tag(input: &[u8], comment: TextSpan) -> bool {
    find_subslice(comment_text(input, &comment), COMMENT_TAG_PREFIX.as_bytes()).is_some()
        && group_comment_bytes(input, &[comment]).blocks.iter().any(|b| b.block_type == CommentBlockType::DASHQL_TAG)
}

/// The text between two comments
fn gap_between<'a>(input: &'a [u8], previous: &TextSpan, next: &TextSpan) -> &'a [u8] {
    let end = previous.end() as usize;
    substr(input, end, (next.offset as usize).saturating_sub(end))
}

/// A slice of the comments: ordinary comments, or comments with tags
struct Unit {
    /// The comments of the unit
    comments: std::ops::Range<usize>,
    /// Does the unit hold tags?
    tagged: bool,
}

/// Split comments into units. A block comment is a unit. A run of line comments on consecutive lines is
/// split into tagged regions, from a `-- @<tag>` line to the end of the run or to an `-- @end` line that
/// older scripts close it with, and the ordinary comments between them.
fn comment_units(input: &[u8], comments: &[TextSpan]) -> Vec<Unit> {
    let opens = |c: &TextSpan| read_comment_tag(input, c).is_some_and(|t| t.name != COMMENT_TAG_END.as_bytes());
    let closes =
        |c: &TextSpan| read_comment_tag(input, c).is_some_and(|t| t.name == COMMENT_TAG_END.as_bytes() && t.alone);
    let mut units = Vec::new();
    let mut i = 0;
    while let Some(&comment) = comments.get(i) {
        if is_block_comment(input, &comment) {
            units.push(Unit { comments: i..i + 1, tagged: block_comment_has_tag(input, comment) });
            i += 1;
            continue;
        }
        let mut run_end = i + 1;
        let mut previous = comment;
        while let Some(&next) = comments.get(run_end).filter(|c| !is_block_comment(input, c)) {
            let gap = gap_between(input, &previous, &next);
            if !is_whitespace(gap) || count_line_breaks(gap) > 1 {
                break;
            }
            previous = next;
            run_end += 1;
        }
        let mut pending = i;
        let mut j = i;
        while j < run_end {
            if !comments.get(j).is_some_and(opens) {
                j += 1;
                continue;
            }
            let mut close = j + 1;
            while close < run_end && !comments.get(close).is_some_and(closes) {
                close += 1;
            }
            let end = (close + 1).min(run_end);
            if pending < j {
                units.push(Unit { comments: pending..j, tagged: false });
            }
            units.push(Unit { comments: j..end, tagged: true });
            pending = end;
            j = end;
        }
        if pending < run_end {
            units.push(Unit { comments: pending..run_end, tagged: false });
        }
        i = run_end;
    }
    units
}

/// Append comments as written, without trailing whitespace
fn append_verbatim(output: &mut Vec<u8>, input: &[u8], comments: &[TextSpan]) {
    for comment in comments {
        start_line(output);
        let mut text = comment_text(input, comment);
        while let [rest @ .., last] = text {
            if !is_space(*last) {
                break;
            }
            text = rest;
        }
        output.extend_from_slice(text);
    }
}

/// Append comments: block comments verbatim, runs of line comments rewrapped. Comments with tags that
/// follow each other with nothing but whitespace between them are merged into one canonical tagged
/// comment, so an annotation reads as one block. Comments with tags that cannot be printed canonically
/// are kept as written, since their content is structured (e.g. JSON) and rewrapping it would break it.
/// A blank line after a unit of comments is kept, so runs of line comments that are separated by a blank line stay
/// separate paragraphs. `following` is the offset of the text after the comments.
pub(super) fn append_comments(
    output: &mut Vec<u8>,
    input: &[u8],
    comments: &[TextSpan],
    max_width: usize,
    following: Option<usize>,
) {
    let units = comment_units(input, comments);
    // The units are non-empty ranges of the comments
    let unit_comments = |unit: &Unit| comments.get(unit.comments.clone()).unwrap_or_default();
    let mut u = 0;
    while let Some(unit) = units.get(u) {
        if !unit.tagged {
            let slice = unit_comments(unit);
            if slice.first().is_some_and(|c| is_block_comment(input, c)) {
                append_verbatim(output, input, slice);
            } else {
                append_wrapped_line_comments(output, input, slice, max_width);
            }
            // A blank line between units or after the last one is kept, the units are separate paragraphs
            if let Some(last) = slice.last() {
                let next = comments.get(unit.comments.end).map(|c| c.offset as usize).or(following);
                let kept = keep_blank_line(output, input, last.end() as usize, next);
                // Runs of line comments that follow each other would be one run in a second run, a blank line keeps
                // them apart
                let is_line_run = |unit: &Unit| {
                    !unit.tagged && unit_comments(unit).first().is_some_and(|c| !is_block_comment(input, c))
                };
                if !kept && is_line_run(unit) && units.get(u + 1).is_some_and(is_line_run) {
                    output.extend_from_slice(b"\n\n");
                }
            }
            u += 1;
            continue;
        }
        // The tagged units that follow after whitespace only
        let mut last = u;
        let mut last_unit = unit;
        while let Some(next) = units.get(last + 1).filter(|next| {
            next.tagged
                && matches!((unit_comments(last_unit).last(), unit_comments(next).first()),
                    (Some(previous), Some(first)) if is_whitespace(gap_between(input, previous, first)))
        }) {
            last += 1;
            last_unit = next;
        }
        let range = unit.comments.start..last_unit.comments.end;
        start_line(output);
        let merged = comments.get(range.clone()).unwrap_or_default();
        match print_tagged_comment(input, merged, max_width) {
            Some(block) => output.extend_from_slice(&block),
            // Units that cannot be merged are printed one by one
            None => {
                for unit in units.get(u..=last).unwrap_or_default() {
                    let slice = unit_comments(unit);
                    start_line(output);
                    match print_tagged_comment(input, slice, max_width) {
                        Some(block) => output.extend_from_slice(&block),
                        None => append_verbatim(output, input, slice),
                    }
                }
            }
        }
        let next = comments.get(range.end).map(|c| c.offset as usize).or(following);
        if let Some(last) = merged.last() {
            keep_blank_line(output, input, last.end() as usize, next);
        }
        u = last + 1;
    }
}

/// Can comments follow a statement on its last line, as in `select 1; -- one`, where the parser reads them as part of
/// the statement again? `statement_end` is the end of the statement in the input, comments before it are inside of the
/// statement and move behind it. They cannot if a comment after the statement does not follow on its line, or if a
/// comment would follow a line comment. A tag stays there too: on a line of its own the next statement would read it
/// as its annotation (see `ParsedScript::descriptions`).
pub(super) fn can_trail(input: &[u8], comments: &[TextSpan], statement_end: usize) -> bool {
    let mut previous_end = statement_end;
    let mut after_line_comment = false;
    for comment in comments {
        let offset = comment.offset as usize;
        if after_line_comment {
            return false;
        }
        if offset >= previous_end && count_line_breaks(substr(input, previous_end, offset - previous_end)) > 0 {
            return false;
        }
        after_line_comment = !is_block_comment(input, comment);
        previous_end = previous_end.max(comment.end() as usize);
    }
    true
}

/// Append comments on the line of a statement, see `can_trail`
pub(super) fn append_trailing_comments(output: &mut Vec<u8>, input: &[u8], comments: &[TextSpan]) {
    for comment in comments {
        output.push(b' ');
        output.extend_from_slice(trim_whitespace(comment_text(input, comment)));
    }
}

/// The number of comments that follow a text end on its line, with nothing but whitespace between them, up to the
/// first line comment
pub(super) fn count_comments_on_line(input: &[u8], comments: &[TextSpan], text_end: usize) -> usize {
    let mut previous_end = text_end;
    let mut count = 0;
    for comment in comments {
        let offset = comment.offset as usize;
        let gap = substr(input, previous_end, offset.saturating_sub(previous_end));
        if offset < previous_end || !is_whitespace(gap) || count_line_breaks(gap) > 0 {
            break;
        }
        count += 1;
        if !is_block_comment(input, comment) {
            break;
        }
        previous_end = comment.end() as usize;
    }
    count
}

/// Append comments inside of a statement that follow its last node, each on a line of its own, before the semicolon
/// that the caller appends. They stay there when the output is formatted again.
pub(super) fn append_comment_lines(output: &mut Vec<u8>, input: &[u8], comments: &[TextSpan]) {
    for comment in comments {
        output.push(b'\n');
        output.extend_from_slice(trim_whitespace(comment_text(input, comment)));
    }
    output.push(b'\n');
}

/// Keep a blank line between the end of comments and the text that follows them at `next`, returns whether there is one
fn keep_blank_line(output: &mut Vec<u8>, input: &[u8], text_end: usize, next: Option<usize>) -> bool {
    let blank = next
        .filter(|&next| next >= text_end)
        .is_some_and(|next| count_line_breaks(substr(input, text_end, next - text_end)) > 1);
    if blank {
        output.extend_from_slice(b"\n\n");
    }
    blank
}

/// Append the comments in front of a statement. With a tag among them they are its annotation: one canonical
/// comment with the ordinary comments as the description on top, like a rewrite of a tag prints it (see
/// `annotation`). Otherwise, or if the annotation cannot be printed canonically, they are appended like other
/// comments. `following` is the offset of the statement.
pub(super) fn append_description(
    output: &mut Vec<u8>,
    input: &[u8],
    comments: &[TextSpan],
    max_width: usize,
    following: Option<usize>,
) {
    let annotation = comment_units(input, comments)
        .iter()
        .any(|unit| unit.tagged)
        .then(|| print_tagged_comment(input, comments, max_width))
        .flatten();
    let Some(block) = annotation else {
        append_comments(output, input, comments, max_width, following);
        return;
    };
    start_line(output);
    output.extend_from_slice(&block);
    // A printed annotation has comments
    if let Some(last) = comments.last() {
        keep_blank_line(output, input, last.end() as usize, following);
    }
}

/// The place of a comment inside of a statement
#[derive(Clone, Copy, PartialEq, Eq)]
enum CommentPlace {
    /// In front of a document
    Before(FmtReg),
    /// At the end of the line of a document
    After(FmtReg),
}

impl CommentPlace {
    fn reg(self) -> FmtReg {
        match self {
            CommentPlace::Before(reg) | CommentPlace::After(reg) => reg,
        }
    }
}

impl<'a> Formatter<'a> {
    /// The text spans of the leaves (`is_leaf`) and their ids, sorted by their offsets
    pub(super) fn leaf_spans(&self) -> Vec<(TextSpan, usize)> {
        let mut leaves: Vec<(TextSpan, usize)> = self
            .ast
            .iter()
            .enumerate()
            .filter(|(_, node)| is_leaf(node.node_type()))
            .map(|(id, node)| (resolve_text_span(&self.scanned.text, &self.scanned.symbols, *node.symbol_span()), id))
            .filter(|(span, _)| span.length > 0)
            .collect();
        leaves.sort_by_key(|(span, _)| span.offset);
        leaves
    }

    /// Place the comments inside of a statement by its leaves, the names, literals and operators that print their own
    /// text, so that a second run finds the same leaves around the same comments (see
    /// docs/agents/core_sql_formatting.md). A line comment on the line of the end of a leaf stays at the end of the
    /// line of that leaf. The other comments go in front of the leaf after them, a line comment on a line of its own.
    /// A comment goes with the outermost document that starts (or ends) with the leaf. Returns the comments without
    /// such a leaf, in their order.
    pub(super) fn attach_inner_comments(
        &self,
        root_id: usize,
        root_span: TextSpan,
        comments: &[TextSpan],
        leaves: &[(TextSpan, usize)],
    ) -> Vec<TextSpan> {
        let statement_reg = self.node_states.get(root_id).map_or(0, |state| state.reg);
        let counts = self.fmt.reference_counts(statement_reg);
        // The leaves of the statement that it prints
        let first = leaves.partition_point(|(span, _)| span.offset < root_span.offset);
        let printed: Vec<(TextSpan, usize)> = leaves
            .get(first..)
            .unwrap_or_default()
            .iter()
            .take_while(|(span, _)| span.end() <= root_span.end())
            .filter(|&&(_, id)| {
                let reg = self.node_states.get(id).map_or(0, |state| state.reg);
                reg != 0 && counts.get(reg as usize).is_some_and(|&count| count > 0)
            })
            .copied()
            .collect();
        let input = self.scanned.text.as_bytes();
        let mut places: Vec<(CommentPlace, TextSpan)> = Vec::new();
        let mut rest = Vec::new();
        for &comment in comments {
            let next = printed.partition_point(|(span, _)| span.offset < comment.offset);
            let previous = next.checked_sub(1).and_then(|i| printed.get(i));
            // A leaf is printed as written, with the comments inside of it, like `-/* a */1`
            if previous.is_some_and(|(span, _)| span.end() > comment.offset) {
                continue;
            }
            let mut place = None;
            if comment.end() <= root_span.end() {
                // A document ends with one line comment, a second one would go on a line of its own and a second
                // run would read it as a comment in front of the leaf after it
                if !is_block_comment(input, &comment) {
                    place = previous
                        .filter(|&&(span, _)| self.ends_on_line_of(span, comment))
                        .and_then(|&(_, id)| self.outermost_at_edge(root_id, id, &counts, false))
                        .filter(|&reg| !self.fmt.ends_with(statement_reg, reg))
                        .map(CommentPlace::After)
                        .filter(|place| !places.iter().any(|(other, _)| other == place));
                }
                if place.is_none() {
                    // A comment after a dot goes in front of the qualified name, the scanner would read no qualified
                    // name before a reserved keyword after it, and a line comment would break the name at the dot
                    let mut next = next;
                    while next > 0 && printed.get(next).is_some_and(|&(span, _)| self.follows_dot(span)) {
                        next -= 1;
                    }
                    place = printed
                        .get(next)
                        .and_then(|&(_, id)| self.outermost_at_edge(root_id, id, &counts, true))
                        .filter(|&reg| !self.fmt.starts_with(statement_reg, reg))
                        .map(CommentPlace::Before);
                }
            }
            match place {
                Some(place) => places.push((place, comment)),
                None => rest.push(comment),
            }
        }
        let text: &'a str = &self.scanned.text;
        let mut done: Vec<FmtReg> = Vec::new();
        for &(place, _) in &places {
            let reg = place.reg();
            if done.contains(&reg) {
                continue;
            }
            done.push(reg);
            let (mut prefix, mut suffix) = (Vec::new(), Vec::new());
            for &(other, comment) in places.iter().filter(|(other, _)| other.reg() == reg) {
                let comment_text =
                    text.get(comment.offset as usize..comment.end() as usize).unwrap_or_default().trim_end();
                match other {
                    CommentPlace::After(_) => suffix.push(self.fmt.line_suffix(comment_text, comment.offset)),
                    // A line comment on a line of its own
                    CommentPlace::Before(_) if !is_block_comment(input, &comment) => {
                        prefix.extend([self.fmt.line_start(), self.fmt.verbatim(comment_text), self.fmt.break_()])
                    }
                    CommentPlace::Before(_) => prefix.extend([self.fmt.verbatim(comment_text), self.fmt.text(" ")]),
                }
            }
            self.fmt.wrap(reg, &prefix, &suffix);
        }
        rest
    }

    /// Does a comment follow a leaf on the line where the leaf ends? Between them there may be only the commas and
    /// opening parentheses that the renderer writes before a line suffix, like `f( -- c`.
    fn ends_on_line_of(&self, leaf: TextSpan, comment: TextSpan) -> bool {
        let text: &str = &self.scanned.text;
        let symbols = &self.scanned.symbols;
        let begin = symbols.partition_point(|s| s.location.offset < leaf.end());
        let mut line_end = leaf.end();
        for symbol in symbols.get(begin..).unwrap_or_default().iter().take_while(|s| s.location.offset < comment.offset)
        {
            if !matches!(
                text.get(symbol.location.offset as usize..symbol.location.end() as usize),
                Some("," | "(" | "[")
            ) {
                return false;
            }
            line_end = symbol.location.end();
        }
        let gap = substr(text.as_bytes(), line_end as usize, comment.offset.saturating_sub(line_end) as usize);
        count_line_breaks(gap) == 0
    }

    /// Does a dot come right before a text?
    fn follows_dot(&self, span: TextSpan) -> bool {
        use dashql_parser::symbol_kind::{S_DOT, S_DOT_STAR_LA, S_DOT_TRAILING};
        let symbols = &self.scanned.symbols;
        let before = symbols.partition_point(|s| s.location.offset < span.offset).checked_sub(1);
        before.and_then(|i| symbols.get(i)).is_some_and(|s| matches!(s.kind, S_DOT | S_DOT_TRAILING | S_DOT_STAR_LA))
    }

    /// The document of a node if it is printed once
    fn printed_reg(&self, id: usize, counts: &[u32]) -> Option<FmtReg> {
        let reg = self.node_states.get(id).map_or(0, |state| state.reg);
        (reg != 0 && counts.get(reg as usize) == Some(&1)).then_some(reg)
    }

    /// The outermost printed document of the ancestors of a node that starts or ends with its document, nothing is
    /// printed between that document and the text of the node
    fn outermost_at_edge(&self, root_id: usize, mut node: usize, counts: &[u32], at_start: bool) -> Option<FmtReg> {
        let mut reg = self.printed_reg(node, counts)?;
        // The parents follow their children in the AST, ancestors without a printed document are skipped
        while let Some(parent) = self.ast.get(node).map(|n| n.parent() as usize).filter(|&p| p > node && p != root_id) {
            node = parent;
            let Some(parent_reg) = self.printed_reg(parent, counts) else { continue };
            let at_edge =
                if at_start { self.fmt.starts_with(parent_reg, reg) } else { self.fmt.ends_with(parent_reg, reg) };
            if !at_edge {
                break;
            }
            reg = parent_reg;
        }
        Some(reg)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spans(input: &str, comments: &[&str]) -> Vec<TextSpan> {
        let mut from = 0;
        comments
            .iter()
            .map(|c| {
                let offset = from + input[from..].find(c).unwrap();
                from = offset + c.len();
                TextSpan::new(offset as u32, c.len() as u32)
            })
            .collect()
    }

    fn format(input: &str, comments: &[&str], max_width: usize) -> String {
        let mut out = Vec::new();
        append_comments(&mut out, input.as_bytes(), &spans(input, comments), max_width, None);
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn rewraps_line_comments() {
        let input = "-- aaa bbb\n-- ccc";
        assert_eq!(format(input, &["-- aaa bbb", "-- ccc"], 120), "-- aaa bbb ccc");
        assert_eq!(format(input, &["-- aaa bbb", "-- ccc"], 10), "-- aaa bbb\n-- ccc");
        assert_eq!(format(input, &["-- aaa bbb", "-- ccc"], 9), "-- aaa\n-- bbb\n-- ccc");
        // Words longer than the line are split
        assert_eq!(format("--abcdefgh", &["--abcdefgh"], 6), "-- abc\n-- def\n-- gh");
    }

    #[test]
    fn wraps_line_comments_between_chars() {
        // Widths count chars and long words are split between them, never inside a UTF-8 sequence
        assert_eq!(format("-- äö üß", &["-- äö üß"], 8), "-- äö üß");
        assert_eq!(format("-- äö üß", &["-- äö üß"], 7), "-- äö\n-- üß");
        assert_eq!(format("--漢字仮名交じり", &["--漢字仮名交じり"], 5), "-- 漢字\n-- 仮名\n-- 交じ\n-- り");
        assert_eq!(format("--ab@漢字", &["--ab@漢字"], 5), "-- a\n-- b@\n-- 漢字");
    }

    #[test]
    fn starts_no_line_with_an_at_sign() {
        // `-- @param` on a line of its own would be a tag, the word stays on the line before
        assert_eq!(format("-- see @param", &["-- see @param"], 12), "-- see @param");
        assert_eq!(format("-- a b @vis c", &["-- a b @vis c"], 8), "-- a b @vis\n-- c");
        // The rest of a split word does not start with it either
        assert_eq!(format("--abc@vis", &["--abc@vis"], 6), "-- ab\n-- c@v\n-- is");
    }

    #[test]
    fn keeps_blank_lines_and_block_comments() {
        // The blank line keeps the paragraphs apart, without it a second run would join them to `-- a b`
        let input = "-- a\n\n-- b\n/* c */";
        assert_eq!(format(input, &["-- a", "-- b", "/* c */"], 120), "-- a\n\n-- b\n/* c */");
        let input = "/* a */\n\n/* b */\n\n\n-- c";
        assert_eq!(format(input, &["/* a */", "/* b */", "-- c"], 120), "/* a */\n\n/* b */\n\n-- c");
        let input = "-- a\n--\n-- b";
        assert_eq!(format(input, &["-- a", "--", "-- b"], 120), "-- a\n--\n-- b");
    }

    #[test]
    fn prints_tagged_regions() {
        // A tagged region ends with the run or with an end line, comments after it are rewrapped
        let input = "-- @vis markdown\n-- **{{a}}**   x\n-- @end\n\n-- x   y";
        let out = format(input, &["-- @vis markdown", "-- **{{a}}**   x", "-- @end", "-- x   y"], 120);
        assert_eq!(out, "/**\n * @vis markdown\n * **{{a}}**   x\n */\n\n-- x y");
        let input = "-- @param Sales.\n-- @end\n-- x   y";
        assert_eq!(format(input, &["-- @param Sales.", "-- @end", "-- x   y"], 120), "/** @param Sales. */\n-- x y");
    }

    /// Format a script that consists of comments, every comment is found by the scanner
    fn format_comments(input: &str) -> String {
        format_comments_within(input, 120)
    }

    fn format_comments_within(input: &str, max_width: usize) -> String {
        let scanned = dashql_parser::scanner::scan(input, 0, 0);
        let mut out = Vec::new();
        append_comments(&mut out, input.as_bytes(), &scanned.comments, max_width, None);
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn prints_vis_block_comments() {
        assert_eq!(format_comments("/*   @board  width=6   height=3 */"), "/** @board width=6 height=3 */");
        assert_eq!(format_comments("/* @flow   x=1  y=2 */"), "/** @flow x=1 y=2 */");
        // The placements of older scripts become their own tags
        assert_eq!(format_comments("/*   @vis   board  width=6   height=3 */"), "/** @board width=6 height=3 */");
        assert_eq!(format_comments("/* @vis card width=6 */"), "/** @board width=6 */");
        assert_eq!(
            format_comments("/* @vis table\n   @vis flow x=1 y=2 */"),
            "/**\n * @vis table\n * @flow x=1 y=2\n */"
        );
        assert_eq!(format_comments("/* @vis table */"), "/** @vis table */");
        let input = "/* @vis vegalite {\"mark\":\"bar\", \"encoding\": {\"x\": {\"field\": \"a\"}}} */";
        assert_eq!(
            format_comments(input),
            "/**\n * @vis vegalite\n * {\"mark\": \"bar\", \"encoding\": {\"x\": {\"field\": \"a\"}}}\n */"
        );
        // The JSON breaks where it does not fit in the comment lines
        assert_eq!(
            format_comments_within(input, 40),
            "/**\n * @vis vegalite\n * {\n *   \"mark\": \"bar\",\n *   \"encoding\": {\"x\": {\"field\": \"a\"}}\n * }\n */"
        );
        // Formatting twice gives the same output
        let once = format_comments("/* @vis vegalite\n{\"mark\":\"bar\"}\n*/");
        assert_eq!(format_comments(&once), once);
        // The args stay on the line of the tag, the JSON goes below them
        let once = format_comments("/* @vis vegalite  highlight = is_emea {\"mark\":\"bar\"} */");
        assert_eq!(once, "/**\n * @vis vegalite highlight=is_emea\n * {\"mark\": \"bar\"}\n */");
        assert_eq!(format_comments(&once), once);
        // `/*` and `*/` in the strings of the JSON are escaped in the block comment, they would nest or end it
        let once = format_comments("-- @vis vegalite {\"title\": \"a */ b /* c\"}");
        assert_eq!(once, "/**\n * @vis vegalite\n * {\"title\": \"a *\\/ b /\\u002a c\"}\n */");
        assert_eq!(format_comments(&once), once);
    }

    #[test]
    fn prints_tagged_line_comments_as_block_comment() {
        let expected = "/**\n * @param Revenue.\n * @board width=6\n * @vis vegalite\n * {\"mark\": \"bar\"}\n */";
        for input in [
            "-- @param Revenue.\n-- @vis board width=6\n-- @vis vegalite\n-- {\"mark\": \"bar\"}",
            "-- @param Revenue.\n-- @vis board width=6\n-- @vis vegalite\n-- {\"mark\": \"bar\"}\n-- @end",
            "/* @param Revenue.\n   @vis board width=6\n   @vis vegalite\n   {\"mark\": \"bar\"}\n*/",
        ] {
            assert_eq!(format_comments(input), expected, "{input}");
        }
        assert_eq!(format_comments(expected), expected);
        // Descriptions keep their lines, an empty line keeps its gutter
        let input = "-- @param\n-- Revenue.\n--\n-- * per region\n-- @end";
        assert_eq!(format_comments(input), "/**\n * @param\n * Revenue.\n *\n * * per region\n */");
        assert_eq!(format_comments("/* @param Revenue. */"), "/** @param Revenue. */");
    }

    #[test]
    fn merges_tagged_comments() {
        let input = "-- @param\n-- Add to timestamps.\n-- @end\n\n/* @vis vegalite\n   {\"mark\": \"bar\"}\n*/";
        assert_eq!(
            format_comments(input),
            "/**\n * @param\n * Add to timestamps.\n * @vis vegalite\n * {\"mark\": \"bar\"}\n */"
        );
        // Ordinary comments between them keep them apart
        let input = "/* @param Sales. */\n-- note\n/* @vis table */";
        assert_eq!(format_comments(input), "/** @param Sales. */\n-- note\n/** @vis table */");
        // The text before the first tag of a block comment goes in front of all tags
        let input = "/* @param Sales. */\n/* Note.\n   @vis table */";
        assert_eq!(format_comments(input), "/**\n * Note.\n *\n * @param Sales.\n * @vis table\n */");
        // Comments that cannot be printed canonically stay apart
        let input = "/* @param Sales. */\n-- @vis markdown\n-- see */ here";
        assert_eq!(format_comments(input), "/** @param Sales. */\n-- @vis markdown\n-- see */ here");
    }

    #[test]
    fn keeps_text_before_the_first_tag() {
        let input = "/* Revenue dashboard.\n      @vis table\n*/";
        assert_eq!(format_comments(input), "/**\n * Revenue dashboard.\n *\n * @vis table\n */");
        // Comments without tags stay as written
        let input = "/* Revenue dashboard.\n      @see x\n*/";
        assert_eq!(format_comments(input), input);
    }

    #[test]
    fn keeps_markdown_and_malformed_json() {
        let input = "/**\n * @vis markdown\n * - {{a}}\n *   - {{b}}\n */";
        assert_eq!(format_comments(input), input);
        let input = "/* @vis vegalite {\"mark\": */";
        assert_eq!(format_comments(input), "/** @vis vegalite {\"mark\": */");
        let input = "/* @vis vegalite\n     {\"mark\":\n  */";
        assert_eq!(format_comments(input), "/**\n * @vis vegalite\n * {\"mark\":\n */");
    }

    #[test]
    fn keeps_tagged_line_comments_that_cannot_be_block_comments() {
        let input = "-- @vis markdown\n-- see */ here";
        assert_eq!(format_comments(input), input);
    }

    #[test]
    fn trims_like_isspace() {
        assert_eq!(trim_whitespace(b"\x0b a \x0c"), b"a");
        assert!(is_whitespace(b" \t\r\n"));
        assert_eq!(substr(b"abc", 5, 2), b"");
        assert_eq!(substr(b"abc", 1, 10), b"bc");
    }
}
