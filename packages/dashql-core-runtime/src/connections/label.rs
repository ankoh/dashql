//! The labels of connections, and what kind of Hyper connection a connection is.

use serde_json::Value;

use super::{ConnectionDetails, ConnectionParams, ConnectionState, ConnectorType};
use crate::hyper::HyperProtocol;

/// Is the connection the embedded Hyper of the app?
pub fn is_hyper_wasm_connection(connection: &ConnectionState) -> bool {
    connection.connector_type() == ConnectorType::Hyper
        && HyperProtocol::of_params(connection.details().setup_params.as_ref()) == HyperProtocol::Wasm
}

/// Does a connection read the attachments of a workbook? The embedded Hyper reads them from OPFS.
pub fn reads_attachments(details: &ConnectionDetails) -> bool {
    details.connector == ConnectorType::Hyper
        && HyperProtocol::of_params(details.setup_params.as_ref()) == HyperProtocol::Wasm
}

/// Where the database of a connection is, e.g. an endpoint. None for the embedded Hyper and without an endpoint.
pub fn connection_location(connection: &ConnectionState) -> Option<String> {
    let params = connection.params();
    params.connector.connector().label_location(&params.params).filter(|location| !location.is_empty())
}

/// The user of a connection as its params name it
pub fn connection_user(connection: &ConnectionState) -> Option<String> {
    let params = connection.params();
    params.connector.connector().login_hint(&params.params)
}

/// The label of a connection: its name and the protocol it speaks
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionLabelParts {
    /// The name, e.g. `Hyper`, `Hyper #2` or the name the user gave the connection
    pub name: String,
    /// The name of the connector, e.g. `Hyper`
    pub connector: String,
    /// The protocol, e.g. `Wasm` or `Http`
    pub detail: String,
}

impl ConnectionLabelParts {
    /// The label as plain text, e.g. `Hyper #2 Wasm`
    pub fn text(&self) -> String {
        format!("{} {}", self.name, self.detail)
    }
}

/// The parts of the label of a connection. A connection is called by the name the user gave it, otherwise after its
/// connector, the ordinal tells it apart from other connections of the same connector.
pub fn connection_label_parts(connection: &ConnectionState, ordinal: Option<u32>) -> ConnectionLabelParts {
    let detail = connection.connector_type().connector().label_detail(connection.details().setup_params.as_ref());
    label_parts(connection.connector_type(), connection.name(), detail, ordinal)
}

/// The parts of the label of a connection of a connector, by the name the user gave it, the detail of its connector
/// and its ordinal
pub fn label_parts(
    connector: ConnectorType,
    name: Option<&str>,
    detail: &str,
    ordinal: Option<u32>,
) -> ConnectionLabelParts {
    let connector = connector.connector().display_name();
    let name = match (name, ordinal) {
        (Some(name), _) => name.to_string(),
        (None, Some(ordinal)) => format!("{connector} #{ordinal}"),
        (None, None) => connector.to_string(),
    };
    ConnectionLabelParts { name, connector: connector.to_string(), detail: detail.to_string() }
}

/// A label for connection params, e.g. while the connection isn't restored. It names the connector and the location
/// of the database that the params describe.
pub fn connection_params_label(params: &ConnectionParams) -> String {
    let connector = params.connector.connector();
    let name = connector.display_name();
    match connector.label_location(&params.params) {
        Some(location) => format!("{name} / {location}"),
        None => format!("{name} {}", connector.label_detail(Some(&params.params))),
    }
}

/// A label for the JSON of connection params, `Connection` for params of no connector
pub fn connection_params_label_of_value(params: &Value) -> String {
    let Value::Object(fields) = params else {
        return "Connection".to_string();
    };
    ConnectionParams::from_object(fields.clone())
        .map_or_else(|_| "Connection".to_string(), |params| connection_params_label(&params))
}
