//! Utilities shared by the modules of the core.

pub mod rope;
pub mod topk;

/// A vector, None when empty
pub fn non_empty<T>(v: Vec<T>) -> Option<Vec<T>> {
    (!v.is_empty()).then_some(v)
}

/// A string, None when empty
pub fn non_empty_str(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.to_string())
}

/// ASCII lower-casing
#[inline]
pub fn tolower_fuzzy(c: u8) -> u8 {
    c.to_ascii_lowercase()
}

/// Compare two byte strings case-insensitively
pub fn ci_cmp(a: &[u8], b: &[u8]) -> std::cmp::Ordering {
    for (x, y) in a.iter().zip(b) {
        match tolower_fuzzy(*x).cmp(&tolower_fuzzy(*y)) {
            std::cmp::Ordering::Equal => continue,
            other => return other,
        }
    }
    a.len().cmp(&b.len())
}

/// Does `text` start with `prefix`, ignoring ASCII case?
pub fn ci_starts_with(text: &[u8], prefix: &[u8]) -> bool {
    text.len() >= prefix.len() && text.iter().zip(prefix).all(|(a, b)| tolower_fuzzy(*a) == tolower_fuzzy(*b))
}

/// Find `needle` in `haystack`, ignoring ASCII case
pub fn ci_find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    if needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|window| ci_starts_with(window, needle))
}

/// A string literal of a text, quotes are doubled: `it's` is `'it''s'`
pub fn quote_string_literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// The text of a string literal as the scanner reads it, `'it''s'` is `it's`. None for other literals, e.g. the
/// escape strings `E'...'`.
pub fn unquote_string_literal(literal: &str) -> Option<String> {
    let inner = literal.strip_prefix('\'')?.strip_suffix('\'')?;
    Some(inner.replace("''", "'"))
}

/// Quote an identifier if it would not round-trip unquoted
pub fn quote_identifier(text: &str) -> String {
    let is_start = |c: u8| c.is_ascii_alphabetic() || c == b'_' || c >= 0x80;
    let is_cont = |c: u8| is_start(c) || c.is_ascii_digit() || c == b'$';
    let bytes = text.as_bytes();
    let requires_quotes = bytes.is_empty()
        || bytes.iter().any(|c| c.is_ascii_uppercase())
        || !bytes.first().is_some_and(|&c| is_start(c))
        || !bytes.iter().all(|&c| is_cont(c));
    if !requires_quotes {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        if c == '"' {
            out.push('"');
        }
        out.push(c);
    }
    out.push('"');
    out
}

/// Quote a column name for a column reference in SQL text, e.g. the projection of a query result. Quotes like
/// `quote_identifier` and also quotes the keywords that are not unreserved: `select user` reads the current user and
/// `select order` does not parse, the columns are `"user"` and `"order"`.
pub fn quote_column_name(text: &str) -> String {
    use dashql_parser::keywords::{Keyword, KeywordCategory};
    let quoted = quote_identifier(text);
    if quoted != text {
        return quoted;
    }
    match Keyword::find(text.as_bytes()) {
        Some(keyword) if keyword.category != KeywordCategory::SqlUnreserved => format!("\"{text}\""),
        _ => quoted,
    }
}
