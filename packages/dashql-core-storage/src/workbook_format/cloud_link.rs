//! The link to a published workbook of a cloud: it names the cloud and the workbook, and opens the latest version or a
//! version that it names.
//!
//! The link carries one parameter, `cloud`, with the link as base64url-encoded JSON (`docs/design/cloud.md`, Cloud
//! Links). Whoever opens it needs the cloud: the params of its connection without secrets and login hints find a cloud
//! of the app or add one, the id of its store tells whether the cloud is the one of the link. The workbook is named by
//! its id, which stays the same across its versions, a move and a rename.

use base64::Engine;
use serde_json::{Map, Value};

use crate::workbook_format::validation::is_valid_uuid;
use dashql_core_runtime::connections::sharing::{descriptor_of_params, sanitize_connection_params_for_sharing};

/// The parameter of a link to a published workbook, also of a link that only asks to set up a cloud
pub const CLOUD_QUERY_PARAMETER: &str = "cloud";

/// A link to a published workbook of a cloud
#[derive(Debug, Clone, PartialEq)]
pub struct CloudLink {
    /// The params of the cloud connection, without secrets and login hints
    pub connection: Value,
    /// The name of the cloud connection, if it has one
    pub name: Option<String>,
    /// The id of the store of DashQL in the cloud, None for a store of a DashQL that gave it none
    pub store_id: Option<String>,
    /// The id of the published workbook
    pub workbook_id: String,
    /// The version to open, the latest without one
    pub version_id: Option<String>,
}

/// An id of the link, lowercase like the cloud store returns its ids
fn link_id(value: Option<&str>, field: &str) -> Result<Option<String>, String> {
    match value {
        None => Ok(None),
        Some(id) if is_valid_uuid(id) => Ok(Some(id.to_ascii_lowercase())),
        Some(_) => Err(format!("the {field} of the cloud link is no UUID")),
    }
}

/// The params of a cloud connection as a link shares them, None for params of an unknown connector
fn shared_connection(params: &Value) -> Option<Value> {
    descriptor_of_params(params)?;
    Some(sanitize_connection_params_for_sharing(params, false))
}

impl CloudLink {
    /// A link with its ids checked and the params of the connection sanitized for sharing
    pub fn new(
        connection: &Value,
        name: Option<&str>,
        store_id: Option<&str>,
        workbook_id: &str,
        version_id: Option<&str>,
    ) -> Result<Self, String> {
        Ok(Self {
            connection: shared_connection(connection).ok_or("the cloud link names no connector of a cloud")?,
            name: name.map(str::trim).filter(|name| !name.is_empty()).map(str::to_string),
            store_id: link_id(store_id, "store")?,
            workbook_id: link_id(Some(workbook_id), "workbook")?.unwrap_or_default(),
            version_id: link_id(version_id, "version")?,
        })
    }

    /// The link as JSON: `connection`, `workbook` and, if present, `name`, `store` and `version`
    pub fn to_json(&self) -> Value {
        let mut object = Map::new();
        object.insert("connection".into(), self.connection.clone());
        if let Some(name) = &self.name {
            object.insert("name".into(), Value::String(name.clone()));
        }
        if let Some(store_id) = &self.store_id {
            object.insert("store".into(), Value::String(store_id.clone()));
        }
        object.insert("workbook".into(), Value::String(self.workbook_id.clone()));
        if let Some(version_id) = &self.version_id {
            object.insert("version".into(), Value::String(version_id.clone()));
        }
        Value::Object(object)
    }

    /// Read a link from its JSON. The params of its connection are sanitized again, a link carries no secrets.
    pub fn from_json(value: &Value) -> Result<Self, String> {
        let object = value.as_object().ok_or("the cloud link is no object")?;
        let text = |field: &str| -> Result<Option<&str>, String> {
            match object.get(field) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::String(text)) => Ok(Some(text)),
                Some(_) => Err(format!("the {field} of the cloud link is no text")),
            }
        };
        let workbook_id = text("workbook")?.ok_or("the cloud link names no workbook")?;
        let connection = object.get("connection").ok_or("the cloud link names no connection")?;
        Self::new(connection, text("name")?, text("store")?, workbook_id, text("version")?)
    }

    /// The URL of the link: `link_base` with the parameter `cloud`. The URL of an http(s) app without a path gets the
    /// path `/`, like `new URL` writes it.
    pub fn to_url(&self, link_base: &str) -> String {
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(self.to_json().to_string());
        format!("{}?{CLOUD_QUERY_PARAMETER}={encoded}", link_base_with_path(link_base))
    }

    /// Read the value of the parameter `cloud`, padded or not
    pub fn from_parameter(value: &str) -> Result<Self, String> {
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(value.trim().trim_end_matches('='))
            .map_err(|_| "the cloud link is no base64url".to_string())?;
        let json: Value = serde_json::from_slice(&bytes).map_err(|_| "the cloud link is no JSON".to_string())?;
        Self::from_json(&json)
    }
}

/// The base of a link: the URL of an http(s) app without a path gets the path `/`
pub fn link_base_with_path(link_base: &str) -> String {
    let mut base = link_base.to_string();
    if let Some(authority) = base.strip_prefix("https://").or_else(|| base.strip_prefix("http://")) {
        if !authority.contains('/') {
            base.push('/');
        }
    }
    base
}
