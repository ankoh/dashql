//! A port of the YAML emitter of rapidyaml 0.12.1 (`c4/yml/emit.def.hpp`) for what the snapshot files hold: a mapping at
//! the root, flow containers on a single line, and plain, quoted and literal scalars.

use super::{ContainerStyle, Node, Scalar, ScalarStyle};

/// Pending whitespace
#[derive(Clone, Copy, PartialEq, Eq)]
enum Pws {
    None,
    Space,
    Newline,
}

/// The state of the YAML emitter
struct Emitter {
    /// The emitted YAML
    out: String,
    /// The indentation level, two spaces per level
    ilevel: usize,
    /// The whitespace to write before the next token
    pws: Pws,
}

/// Emit a root mapping (`emitrs_yaml(tree.rootref())`)
pub fn emit_root(root: &Node) -> String {
    let mut e = Emitter::new();
    e.visit_blck_container(root);
    e.write_pws_and_pend(Pws::None);
    e.out
}

/// The post-processing of the snapshot files: a blank line before every entry of the top-level sequence, and no
/// trailing spaces.
pub fn inject_blank_lines(yaml: &mut String) {
    let spaced = yaml.replace("\n  - ", "\n\n  - ");
    let mut out = String::with_capacity(spaced.len());
    for (i, line) in spaced.split('\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        out.push_str(line.trim_end_matches(' '));
    }
    *yaml = out;
}

/// Is a node a container in block style? Empty containers are in flow style.
fn is_block(node: &Node) -> bool {
    match node {
        Node::Seq(items, style) => !items.is_empty() && *style != ContainerStyle::Flow,
        Node::Map(entries, style) => !entries.is_empty() && *style != ContainerStyle::Flow,
        Node::Scalar(_) => false,
    }
}

/// `scalar_style_choose`
pub(super) fn scalar_style_choose(s: Option<&str>) -> ScalarStyle {
    match s {
        None => ScalarStyle::Plain,
        Some("") => ScalarStyle::SingleQuoted,
        Some(s) => {
            let ws = |c: char| matches!(c, ' ' | '\n' | '\t');
            if s.starts_with(ws) || s.ends_with(ws) {
                ScalarStyle::DoubleQuoted
            } else if scalar_style_query_plain(s) {
                ScalarStyle::Plain
            } else {
                ScalarStyle::SingleQuoted
            }
        }
    }
}

/// The style that keeps the line breaks of a scalar. A YAML reader folds the line breaks of a plain or single-quoted
/// scalar and turns every line break of a block literal into `\n` (a lone `\r` ends a line too), so only a literal holds
/// `\n` and a scalar with other line breaks is double-quoted with escapes. Unlike rapidyaml, which doubles the `\n` of
/// plain and single-quoted scalars and writes carriage returns as they are.
fn keep_line_breaks(s: &str, style: ScalarStyle) -> ScalarStyle {
    if s.contains('\r') || (s.contains('\n') && style != ScalarStyle::Literal) {
        ScalarStyle::DoubleQuoted
    } else {
        style
    }
}

/// `scalar_style_query_plain`
fn scalar_style_query_plain(s: &str) -> bool {
    // A negative number, anything else that starts with `-` is quoted
    if s.strip_prefix('-').is_some_and(|n| n.starts_with(|c: char| c.is_ascii_digit() || c == '.')) {
        return s.parse::<f64>().is_ok();
    }
    !s.starts_with(|c: char| "-:?*&,'\"{}[]|>%#@`\r".contains(c))
        && !s.ends_with([':', '#'])
        && !s.contains(['\n', '#', ':', '[', ']', '{', '}', ','])
}

impl Emitter {
    fn new() -> Self {
        Self { out: String::new(), ilevel: 0, pws: Pws::None }
    }

    fn write(&mut self, s: &str) {
        self.out.push_str(s);
    }

    fn indent(&mut self, level: usize) {
        for _ in 0..2 * level {
            self.out.push(' ');
        }
    }

    fn newl(&mut self) {
        self.out.push('\n');
    }

    fn pend(&mut self, pws: Pws) {
        self.pws = pws;
    }

    fn write_pws_and_pend(&mut self, next: Pws) {
        match self.pws {
            Pws::Space => self.write(" "),
            Pws::Newline => {
                self.newl();
                self.indent(self.ilevel);
            }
            Pws::None => {}
        }
        self.pws = next;
    }

    fn visit_blck_container(&mut self, node: &Node) {
        self.write_pws_and_pend(Pws::None);
        if is_block(node) {
            self.visit_blck(node);
        } else {
            self.visit_flow(node);
        }
    }

    fn blck_seq_open_entry(&mut self) {
        self.write_pws_and_pend(Pws::None);
        self.write_pws_and_pend(Pws::Space);
        self.write("-");
    }

    fn blck_map_open_entry(&mut self, key: &Scalar, value: &Node) {
        self.map_key(key);
        if is_block(value) {
            self.pend(Pws::Newline);
        }
    }

    /// The style of a value in block context
    fn blck_val_style(s: &Scalar) -> ScalarStyle {
        match s.style {
            ScalarStyle::Auto => scalar_style_choose(s.text.as_deref()),
            style => style,
        }
    }

    /// The style of a scalar in flow context, block styles are not allowed there
    fn flow_val_style(s: &Scalar) -> ScalarStyle {
        match s.style {
            ScalarStyle::Plain | ScalarStyle::SingleQuoted | ScalarStyle::DoubleQuoted => s.style,
            _ => scalar_style_choose(s.text.as_deref()),
        }
    }

    fn visit_blck(&mut self, node: &Node) {
        match node {
            Node::Seq(items, _) => {
                for item in items {
                    self.blck_seq_open_entry();
                    match item {
                        Node::Scalar(s) => {
                            self.write_pws_and_pend(Pws::None);
                            self.blck_write_scalar(s.as_str(), Self::blck_val_style(s));
                        }
                        container => {
                            self.ilevel += 1;
                            self.visit_blck_container(container);
                            self.ilevel -= 1;
                        }
                    }
                    self.pend(Pws::Newline);
                }
            }
            Node::Map(entries, _) => {
                for (key, value) in entries {
                    self.blck_map_open_entry(key, value);
                    match value {
                        Node::Scalar(s) => {
                            self.write_pws_and_pend(Pws::None);
                            self.blck_write_scalar(s.as_str(), Self::blck_val_style(s));
                        }
                        container => {
                            self.ilevel += 1;
                            self.visit_blck_container(container);
                            self.ilevel -= 1;
                        }
                    }
                    self.pend(Pws::Newline);
                }
            }
            Node::Scalar(_) => unreachable!(),
        }
    }

    fn map_key(&mut self, key: &Scalar) {
        self.write_pws_and_pend(Pws::None);
        self.flow_write_scalar(key.as_str(), Self::flow_val_style(key));
        self.write_pws_and_pend(Pws::Space);
        self.write(":");
    }

    fn flow_value(&mut self, value: &Node) {
        match value {
            Node::Scalar(s) => {
                self.write_pws_and_pend(Pws::None);
                self.flow_write_scalar(s.as_str(), Self::flow_val_style(s));
            }
            container => {
                self.write_pws_and_pend(Pws::None);
                self.visit_flow(container);
            }
        }
    }

    fn visit_flow(&mut self, node: &Node) {
        match node {
            Node::Seq(items, _) => {
                self.write("[");
                for (i, item) in items.iter().enumerate() {
                    self.write_pws_and_pend(Pws::None);
                    self.flow_value(item);
                    if i + 1 != items.len() {
                        self.write_pws_and_pend(Pws::None);
                        self.write(",");
                    }
                }
                self.write("]");
            }
            Node::Map(entries, _) => {
                self.write("{");
                for (i, (key, value)) in entries.iter().enumerate() {
                    self.map_key(key);
                    self.flow_value(value);
                    if i + 1 != entries.len() {
                        self.write_pws_and_pend(Pws::None);
                        // Unlike rapidyaml, a space after the comma: the snapshots list items as single-line maps
                        self.write(", ");
                    }
                }
                self.write_pws_and_pend(Pws::None);
                self.write("}");
            }
            Node::Scalar(_) => unreachable!(),
        }
    }

    fn flow_write_scalar(&mut self, s: &str, style: ScalarStyle) {
        match keep_line_breaks(s, style) {
            ScalarStyle::SingleQuoted => self.write_scalar_squo(s),
            ScalarStyle::DoubleQuoted => self.write_scalar_dquo(s),
            _ => self.write(s),
        }
    }

    fn blck_write_scalar(&mut self, s: &str, style: ScalarStyle) {
        match keep_line_breaks(s, style) {
            ScalarStyle::Literal => self.write_scalar_literal(s, self.ilevel),
            style => self.flow_write_scalar(s, style),
        }
    }

    fn write_scalar_squo(&mut self, text: &str) {
        self.write("'");
        self.write(&text.replace('\'', "''"));
        self.write("'");
    }

    fn write_scalar_dquo(&mut self, text: &str) {
        let s = text.as_bytes();
        let mut pos = 0;
        self.write("\"");
        for (i, &c) in s.iter().enumerate() {
            let escaped = match c {
                b'"' => "\\\"",
                b'\\' => "\\\\",
                b'\n' => "\\n",
                b'\r' => "\\r",
                0x08 => "\\b",
                _ => continue,
            };
            self.write(&text[pos..i]);
            self.write(escaped);
            pos = i + 1;
        }
        if pos < s.len() {
            self.write(&text[pos..]);
        }
        self.write("\"");
    }

    fn write_scalar_literal(&mut self, text: &str, ilevel: usize) {
        let trimmed = text.trim_end_matches('\n');
        let newlines_at_end = text.len() - trimmed.len();
        let newline_only = trimmed.is_empty() && !text.is_empty();
        self.write("|");
        // The indentation and chomping indicators
        if text.trim_start_matches('\n').starts_with([' ', '\t']) {
            self.write("2");
        }
        if newlines_at_end == 0 {
            self.write("-");
        } else if newlines_at_end > 1 || newline_only {
            self.write("+");
        }
        if !trimmed.is_empty() {
            self.newl();
            let t = trimmed.as_bytes();
            let mut pos = 0;
            for i in 0..t.len() {
                if t[i] != b'\n' {
                    continue;
                }
                self.indent(ilevel + 1);
                self.write(&trimmed[pos..=i]);
                pos = i + 1;
            }
            if pos < t.len() {
                self.indent(ilevel + 1);
                self.write(&trimmed[pos..]);
            }
        }
        for _ in usize::from(!newline_only)..newlines_at_end {
            self.newl();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chooses_like_rapidyaml() {
        assert_eq!(scalar_style_choose(Some("a")), ScalarStyle::Plain);
        assert_eq!(scalar_style_choose(Some("-1")), ScalarStyle::Plain);
        assert_eq!(scalar_style_choose(Some("-a")), ScalarStyle::SingleQuoted);
        assert_eq!(scalar_style_choose(Some("a: b")), ScalarStyle::SingleQuoted);
        assert_eq!(scalar_style_choose(Some("--")), ScalarStyle::SingleQuoted);
        assert_eq!(scalar_style_choose(Some("-.5")), ScalarStyle::Plain);
        assert_eq!(scalar_style_choose(Some("-1.5e-3")), ScalarStyle::Plain);
        assert_eq!(scalar_style_choose(Some("-1a")), ScalarStyle::SingleQuoted);
        assert_eq!(scalar_style_choose(Some("a ")), ScalarStyle::DoubleQuoted);
        assert_eq!(scalar_style_choose(Some("")), ScalarStyle::SingleQuoted);
        assert_eq!(scalar_style_choose(None), ScalarStyle::Plain);
    }

    #[test]
    fn writes_block_literals() {
        let mut e = Emitter::new();
        e.write_scalar_literal("a\n\nb\n\n", 1);
        // Empty lines are indented too, the snapshotter strips trailing spaces afterwards
        assert_eq!(e.out, "|+\n    a\n    \n    b\n");
        let mut e = Emitter::new();
        e.write_scalar_literal(" a", 0);
        assert_eq!(e.out, "|2-\n   a");
    }

    #[test]
    fn double_quotes_line_breaks_outside_of_literals() {
        let carriage_returns = ("select 1 -- one\r\n, 'a\rb'\n", "\"select 1 -- one\\r\\n, 'a\\rb'\\n\"");
        let newlines = ("a\n b", "\"a\\n b\"");
        for (style, (text, expected)) in [
            (ScalarStyle::Literal, carriage_returns),
            (ScalarStyle::Plain, carriage_returns),
            (ScalarStyle::SingleQuoted, carriage_returns),
            (ScalarStyle::Auto, carriage_returns),
            (ScalarStyle::Plain, newlines),
            (ScalarStyle::SingleQuoted, newlines),
            (ScalarStyle::Auto, newlines),
        ] {
            let mut root = Node::map();
            root.push("a", Node::Scalar(Scalar::new(text, style)));
            let yaml = emit_root(&root);
            assert_eq!(yaml, format!("a: {expected}\n"));
            let read = crate::ryml::parse::parse(&yaml).unwrap().unwrap();
            assert_eq!(read.get("a").and_then(Node::val), Some(text));
        }
    }
}
