//! The YAML of the snapshot files: access to the maps of a case, and one writer with one rule for all files.

use yaml_rust2::Yaml;

/// A map or a list takes one line if it fits into this width with its indentation and holds no literal block
const MAX_WIDTH: usize = 120;

/// The maps, lists and texts of a case
pub trait YamlExt {
    /// The value of a key of a map
    fn get(&self, key: &str) -> Option<&Yaml>;
    fn get_mut(&mut self, key: &str) -> Option<&mut Yaml>;
    /// The scalar of a key of a map as text, empty if it is missing or null
    fn text(&self, key: &str) -> String;
    /// The items of a list, none for anything else
    fn items(&self) -> &[Yaml];
    /// Set a key of a map, a new one goes to the end
    fn set(&mut self, key: &str, value: Yaml);
    /// Set the keys of another map
    fn extend(&mut self, other: Yaml);
}

impl YamlExt for Yaml {
    fn get(&self, key: &str) -> Option<&Yaml> {
        self.as_hash()?.get(&string(key))
    }

    fn get_mut(&mut self, key: &str) -> Option<&mut Yaml> {
        match self {
            Yaml::Hash(entries) => entries.get_mut(&string(key)),
            _ => None,
        }
    }

    fn text(&self, key: &str) -> String {
        match self.get(key) {
            Some(Yaml::String(text) | Yaml::Real(text)) => text.clone(),
            Some(Yaml::Integer(value)) => value.to_string(),
            Some(Yaml::Boolean(value)) => value.to_string(),
            _ => String::new(),
        }
    }

    fn items(&self) -> &[Yaml] {
        self.as_vec().map_or(&[], Vec::as_slice)
    }

    fn set(&mut self, key: &str, value: Yaml) {
        if let Some(entry) = self.get_mut(key) {
            *entry = value;
        } else if let Yaml::Hash(entries) = self {
            entries.insert(string(key), value);
        }
    }

    fn extend(&mut self, other: Yaml) {
        for (key, value) in other.into_hash().unwrap_or_default() {
            self.set(key.as_str().unwrap_or_default(), value);
        }
    }
}

pub fn string(text: impl Into<String>) -> Yaml {
    Yaml::String(text.into())
}

pub fn int(value: impl Into<i64>) -> Yaml {
    Yaml::Integer(value.into())
}

/// Write a snapshot file: a blank line before every case, the entries of a case on lines of their own. Below them a map
/// or a list takes one line if it fits. Texts of several lines are literal blocks, others are plain or need quotes: single
/// ones, or double ones around a single quote or a control character.
pub fn write_cases(name: &str, cases: &[Yaml]) -> String {
    let mut out = format!("{name}:\n");
    for case in cases {
        out.push_str("\n  - ");
        write_entries(&mut out, case, 4);
    }
    out
}

/// Write the entries of a map or a list on lines of their own, the first one continues the current line
fn write_entries(out: &mut String, node: &Yaml, indent: usize) {
    if let Yaml::Hash(entries) = node {
        for (i, (key, value)) in entries.iter().enumerate() {
            out.push_str(&" ".repeat(if i == 0 { 0 } else { indent }));
            out.push_str(&one_line(key, false));
            out.push(':');
            write_value(out, value, indent);
        }
    }
    for (i, item) in node.items().iter().enumerate() {
        out.push_str(&" ".repeat(if i == 0 { 0 } else { indent }));
        out.push('-');
        write_value(out, item, indent);
    }
}

/// Write a value after the `:` or `-` of its entry
fn write_value(out: &mut String, value: &Yaml, indent: usize) {
    if let Some(text) = value.as_str().filter(|text| is_literal(text)) {
        // Leading whitespace needs the indentation, `-` drops the line break at the end and `+` keeps several
        let leading = if text.starts_with([' ', '\n']) { "2" } else { "" };
        let end = if !text.ends_with('\n') {
            "-"
        } else if text.ends_with("\n\n") {
            "+"
        } else {
            ""
        };
        out.push_str(&format!(" |{leading}{end}\n"));
        for line in text.strip_suffix('\n').unwrap_or(text).split('\n') {
            if !line.is_empty() {
                out.push_str(&" ".repeat(indent + 2));
                out.push_str(line);
            }
            out.push('\n');
        }
        return;
    }
    let is_container = matches!(value, Yaml::Hash(_) | Yaml::Array(_));
    if !is_container || !has_literal(value) {
        let line = one_line(value, false);
        let start = out.rfind('\n').map_or(0, |i| i + 1);
        if !is_container || out[start..].len() + 1 + line.len() <= MAX_WIDTH {
            out.push(' ');
            out.push_str(&line);
            out.push('\n');
            return;
        }
    }
    if out.ends_with(':') {
        out.push('\n');
        out.push_str(&" ".repeat(indent + 2));
    } else {
        out.push(' ');
    }
    write_entries(out, value, indent + 2);
}

/// Is a text a literal block? A block loses spaces at the end of a line and holds no control characters.
fn is_literal(text: &str) -> bool {
    text.contains('\n')
        && !text.trim().is_empty()
        && !text.split('\n').any(|line| line.ends_with(' '))
        && !text.contains(|c: char| c.is_control() && !matches!(c, '\n' | '\t'))
}

fn has_literal(node: &Yaml) -> bool {
    match node {
        Yaml::String(text) => is_literal(text),
        Yaml::Hash(entries) => entries.values().any(has_literal),
        _ => node.items().iter().any(has_literal),
    }
}

/// A value on one line
fn one_line(node: &Yaml, in_container: bool) -> String {
    match node {
        Yaml::String(text) if is_plain(text, in_container) => text.clone(),
        Yaml::String(text) if !text.contains(|c: char| c == '\'' || c.is_control()) => format!("'{text}'"),
        // A JSON string is a double-quoted YAML string
        Yaml::String(text) => serde_json::Value::from(text.as_str()).to_string(),
        Yaml::Real(number) => number.clone(),
        Yaml::Integer(value) => value.to_string(),
        Yaml::Boolean(value) => value.to_string(),
        Yaml::Array(items) => {
            let items: Vec<String> = items.iter().map(|item| one_line(item, true)).collect();
            format!("[{}]", items.join(", "))
        }
        Yaml::Hash(entries) => {
            let entry = |(key, value)| format!("{}: {}", one_line(key, true), one_line(value, true));
            let entries: Vec<String> = entries.iter().map(entry).collect();
            format!("{{{}}}", entries.join(", "))
        }
        Yaml::Null | Yaml::Alias(_) | Yaml::BadValue => "null".to_string(),
    }
}

/// Does a text read as itself without quotes? In a container on one line only a word does, for the reader.
fn is_plain(text: &str, in_container: bool) -> bool {
    matches!(Yaml::from_str(text), Yaml::String(_))
        && text.trim() == text
        && !text.starts_with(|c| "-?:,[]{}#&*!|>'\"%@`".contains(c))
        && !text.ends_with(':')
        && !text.contains(": ")
        && !text.contains(" #")
        && !text.contains(char::is_control)
        && !(in_container && text.contains([' ', ',', '[', ']', '{', '}']))
}

#[cfg(test)]
mod tests {
    use super::*;
    use yaml_rust2::YamlLoader;

    fn read(text: &str) -> Yaml {
        YamlLoader::load_from_str(text).unwrap().remove(0)
    }

    #[test]
    fn writes_one_format() {
        let cases =
            "a-snapshots: [{name: x, input: \"select 1,\\n  2\\n\", empty: '', number: \"1\", list: [1, 'b, c'], \
                     nothing: null, map: {a: {b: 'c: d'}}, rows: [{sql: \"a\\nb\"}, {sql: b}]}, {name: y}]";
        let written = "a-snapshots:\n
  - name: x
    input: |
      select 1,
        2
    empty: ''
    number: '1'
    list: [1, 'b, c']
    nothing: null
    map: {a: {b: 'c: d'}}
    rows:
      - sql: |-
          a
          b
      - {sql: b}

  - name: y
";
        assert_eq!(write_cases("a-snapshots", read(cases)["a-snapshots"].items()), written);
        assert_eq!(read(written), read(cases));
    }

    #[test]
    fn texts_read_as_written() {
        for text in [
            "", " ", "\n", "a ", " a", "~", "1.5", "true", "-", "- a", "a: b", "a:", "a #b", "a,b", "[a]", "'a'",
            "\"a\"", "a\tb", "a\r\nb", "a\nb", "a\nb\n", "a\nb\n\n", "\na\n", "  a\nb", "a \nb", "a\n\nb", "ä\u{1}",
        ] {
            let case = Yaml::Hash(
                [(string("a"), string(text)), (string("b"), Yaml::Array(vec![string(text)]))].into_iter().collect(),
            );
            let written = write_cases("cases", std::slice::from_ref(&case));
            assert_eq!(read(&written)["cases"][0], case, "{written}");
        }
    }
}
