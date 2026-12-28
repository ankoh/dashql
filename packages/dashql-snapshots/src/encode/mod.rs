//! The snapshot categories, a module per category. `complete` adds to a case of a template what the code produces,
//! as YAML.

pub mod analyzer;
pub mod compiler;
pub mod completion;
pub mod dataflow;
pub mod diff;
pub mod edits;
pub mod formatter;
pub mod migration;
pub mod parser;
pub mod planner;
pub mod query_profile;
pub mod visualize;

use crate::yaml::{int, string};
use dashql_core::catalog::CatalogEntryId;
use yaml_rust2::yaml::Hash;
use yaml_rust2::Yaml;

/// Texts shorter than this are encoded in full, longer ones as prefix..suffix
const INLINE_LOCATION_CAP: usize = 20;
/// The length of the prefix and suffix of long texts
const LOCATION_HINT_LENGTH: usize = 10;

/// A YAML mapping under construction, keys in insertion order
#[derive(Default)]
pub struct Map(Hash);

impl Map {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&mut self, key: &str, value: Yaml) -> &mut Self {
        self.0.insert(string(key), value);
        self
    }

    pub fn text(&mut self, key: &str, value: &str) -> &mut Self {
        self.insert(key, string(value))
    }

    pub fn int(&mut self, key: &str, value: i64) -> &mut Self {
        self.insert(key, int(value))
    }

    pub fn boolean(&mut self, key: &str, value: bool) -> &mut Self {
        self.insert(key, Yaml::Boolean(value))
    }

    pub fn into_yaml(self) -> Yaml {
        Yaml::Hash(self.0)
    }
}

/// An object of a catalog entry as `origin:index`, e.g. the table `1:0`, the first table of the entry 1
pub fn object_id_text(origin: CatalogEntryId, object: u32) -> String {
    format!("{origin}:{object}")
}

/// The text of a location: in full if short, otherwise as prefix..suffix
pub fn location_text(text: &str, offset: u32, length: u32) -> String {
    let bytes = text.as_bytes();
    let offset = offset as usize;
    let length = length as usize;
    let slice =
        |b: usize, n: usize| String::from_utf8_lossy(&bytes[b.min(bytes.len())..(b + n).min(bytes.len())]).into_owned();
    if length < INLINE_LOCATION_CAP {
        slice(offset, length)
    } else {
        let hint = LOCATION_HINT_LENGTH.min(length);
        format!("{}..{}", slice(offset, hint), slice(offset + length - hint, hint))
    }
}

/// Insert the text of a location
pub fn encode_location_text(map: &mut Map, text: &str, offset: u32, length: u32, key: &str) {
    map.text(key, &location_text(text, offset, length));
}

/// Insert the byte range of a location: `key: [begin,end]`
pub fn encode_location_range(map: &mut Map, offset: u32, length: u32, key: &str) {
    map.insert(key, Yaml::Array(vec![int(offset), int(offset + length)]));
}
