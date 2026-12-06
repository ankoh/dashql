//! The link to a published workbook of a cloud: it names the store of the cloud and the workbook, and opens the latest
//! version or a version that it names.
//!
//! The path names what opens, `/clouds/<store>/workbooks/<workbook>[/versions/<version>]`, all of them UUIDs: the
//! store of DashQL in the cloud, the published workbook, which keeps its id across versions, a move and a rename, and
//! the version. A preview shows at the path of its version. A link that leaves the app adds how to reach the cloud, the
//! parameter `cloud` with base64url-encoded JSON of the params of the cloud connection without secrets and login hints
//! and its name, so that whoever opens it finds the cloud among theirs or adds it (`docs/design/cloud.md`, Cloud Links).

use base64::Engine;
use serde_json::{Map, Value};

use crate::workbook_format::validation::is_valid_uuid;
use dashql_core_runtime::connections::sharing::{descriptor_of_params, sanitize_connection_params_for_sharing};

/// The parameter of a link that names the cloud connection, also of a link that only asks to set up a cloud
pub const CLOUD_QUERY_PARAMETER: &str = "cloud";

/// A link to a published workbook of a cloud
#[derive(Debug, Clone, PartialEq)]
pub struct CloudLink {
    /// The id of the store of DashQL in the cloud
    pub store_id: String,
    /// The id of the published workbook
    pub workbook_id: String,
    /// The version to open, the latest without one
    pub version_id: Option<String>,
    /// The params of the cloud connection without secrets and login hints, None for a path in the app
    pub connection: Option<Value>,
    /// The name of the cloud connection, if it has one
    pub name: Option<String>,
}

/// An id of the link, lowercase like the cloud store returns its ids
fn link_id(id: &str, field: &str) -> Result<String, String> {
    if is_valid_uuid(id) {
        Ok(id.to_ascii_lowercase())
    } else {
        Err(format!("the {field} of the cloud link is no UUID"))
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
        store_id: &str,
        workbook_id: &str,
        version_id: Option<&str>,
        connection: Option<&Value>,
        name: Option<&str>,
    ) -> Result<Self, String> {
        let connection = match connection {
            Some(params) => Some(shared_connection(params).ok_or("the cloud link names no connector of a cloud")?),
            None => None,
        };
        Ok(Self {
            store_id: link_id(store_id, "store")?,
            workbook_id: link_id(workbook_id, "workbook")?,
            version_id: version_id.map(|id| link_id(id, "version")).transpose()?,
            connection,
            name: name.map(str::trim).filter(|name| !name.is_empty()).map(str::to_string),
        })
    }

    /// The path of the link in the app
    pub fn path(&self) -> String {
        let mut path = format!("/clouds/{}/workbooks/{}", self.store_id, self.workbook_id);
        if let Some(version_id) = &self.version_id {
            path.push_str("/versions/");
            path.push_str(version_id);
        }
        path
    }

    /// The URL of the link: the path on `link_base`, the URL of the app, and the parameter `cloud` if the link names
    /// the connection. An empty base gives the path in the app.
    pub fn to_url(&self, link_base: &str) -> String {
        let mut url = format!("{}{}", link_base.trim_end_matches('/'), self.path());
        if let Some(connection) = &self.connection {
            let mut object = Map::new();
            object.insert("connection".into(), connection.clone());
            if let Some(name) = &self.name {
                object.insert("name".into(), Value::String(name.clone()));
            }
            let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Value::Object(object).to_string());
            url.push_str(&format!("?{CLOUD_QUERY_PARAMETER}={encoded}"));
        }
        url
    }

    /// Read a link from the path of the app and the value of the parameter `cloud`, padded or not. None for a path
    /// outside of `/clouds/`, an error for a path below it or a parameter that is no link. The params of the connection
    /// are sanitized again, a link carries no secrets into a connection.
    pub fn read(path: &str, parameter: Option<&str>) -> Result<Option<Self>, String> {
        let Some(rest) = path.strip_prefix("/clouds/") else {
            return Ok(None);
        };
        let segments: Vec<&str> = rest.trim_end_matches('/').split('/').collect();
        let (store_id, workbook_id, version_id) = match segments.as_slice() {
            [store, "workbooks", workbook] => (*store, *workbook, None),
            [store, "workbooks", workbook, "versions", version] => (*store, *workbook, Some(*version)),
            _ => return Err("the path names no published workbook of a cloud".into()),
        };
        let (connection, name) = match parameter.map(str::trim).filter(|value| !value.is_empty()) {
            Some(value) => {
                let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .decode(value.trim_end_matches('='))
                    .map_err(|_| "the cloud of the link is no base64url".to_string())?;
                let json: Value =
                    serde_json::from_slice(&bytes).map_err(|_| "the cloud of the link is no JSON".to_string())?;
                let object = json.as_object().ok_or("the cloud of the link is no object")?;
                let connection = object.get("connection").ok_or("the cloud link names no connection")?.clone();
                let name = match object.get("name") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(name)) => Some(name.clone()),
                    Some(_) => return Err("the name of the cloud link is no text".into()),
                };
                (Some(connection), name)
            }
            None => (None, None),
        };
        Self::new(store_id, workbook_id, version_id, connection.as_ref(), name.as_deref()).map(Some)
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
