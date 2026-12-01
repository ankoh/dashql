//! The labels of connections, and what kind of Hyper connection a connection is.

use serde_json::Value;

use super::{ConnectionDetails, ConnectionParams, ConnectionState, ConnectorType, SALESFORCE_CATALOG_DATABASE};
use crate::hyper::local_cloud::{embedded_cloud_databases, LOCAL_CLOUD_DATABASE_ALIAS, LOCAL_CLOUD_DATABASE_PATH};
use crate::hyper::HyperProtocol;

/// Is the connection the embedded Hyper of the app? A connection of the embedded Hyper that attaches a database of the
/// clouds folder, the local cloud, is a connection of its own like one to a server.
pub fn is_hyper_wasm_connection(connection: &ConnectionState) -> bool {
    let setup_params = connection.details().setup_params.as_ref();
    connection.connector_type() == ConnectorType::Hyper
        && HyperProtocol::of_params(setup_params) == HyperProtocol::Wasm
        && embedded_cloud_databases(setup_params).is_empty()
}

/// Does a connection read the attachments of a workbook? The embedded Hyper reads them from OPFS.
pub fn reads_attachments(details: &ConnectionDetails) -> bool {
    details.connector_type() == ConnectorType::Hyper
        && HyperProtocol::of_params(details.setup_params.as_ref()) == HyperProtocol::Wasm
}

/// Is a connection a local cloud: a connection of the embedded Hyper that attaches the database of the local cloud?
pub fn is_local_cloud(params: &ConnectionParams) -> bool {
    params.connector == ConnectorType::Hyper
        && embedded_cloud_databases(Some(&params.params))
            .iter()
            .any(|database| database.path == LOCAL_CLOUD_DATABASE_PATH && database.alias == LOCAL_CLOUD_DATABASE_ALIAS)
}

/// Can a connection be a cloud? It has to keep the tables of DashQL: a Hyper server whose credentials the user enters,
/// Database.com, or the local cloud that keeps them in a database of the browser to try the cloud. The embedded Hyper
/// itself keeps its database only as long as the window, the credentials of a Hyper link live only in its tab, and
/// Salesforce Data Cloud and Trino don't write.
pub fn is_cloud_capable(params: &ConnectionParams) -> bool {
    match params.connector {
        ConnectorType::Dbcom => true,
        ConnectorType::Hyper => {
            matches!(HyperProtocol::of_params(Some(&params.params)), HyperProtocol::V3Grpc | HyperProtocol::V3Http)
                || is_local_cloud(params)
        }
        ConnectorType::SalesforceDataCloud | ConnectorType::Trino => false,
    }
}

/// The database of DashQL in the sessions of a connection that can be a cloud, by the alias that they attach it as:
/// Database.com attaches the Hyper Cloud database of its settings as `lakehouse`, a Hyper server and the local cloud
/// attach it as `dashql`. None for a connection that can't be a cloud.
pub fn cloud_database(params: &ConnectionParams) -> Option<&'static str> {
    if !is_cloud_capable(params) {
        return None;
    }
    Some(if params.connector == ConnectorType::Dbcom {
        SALESFORCE_CATALOG_DATABASE
    } else {
        LOCAL_CLOUD_DATABASE_ALIAS
    })
}

/// Does a connection offer an operational overview?
pub fn supports_connection_overview(connection: &ConnectionState) -> bool {
    connection.connector_type() == ConnectorType::Hyper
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
