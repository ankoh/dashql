//! The connectors of the runtime. What a connector decides on its own is a method of `Connector`, implemented once per
//! connector in the module of the connector (`hyper::connector`, `trino::connector`, `salesforce::connector`), and
//! `ConnectorType::connector` finds the implementation. Generic code asks the connector instead of matching on the
//! connector type.
//!
//! The methods need no host. `read_catalog` reads the catalog over the host that the catalog loader gives it: queries, a
//! fresh channel and HTTP requests. The setups (`connection_setup`) and the queries (`executor`) differ in what they ask
//! of the host, they are functions per connector behind host traits of their own and not part of the trait, see
//! docs/design/dashql_core.md.

use futures_util::future::LocalBoxFuture;

use super::details::{CatalogNameDefaults, ConnectionDetails, Timestamp};
use super::params::{ConnectorType, JsonObject};
use super::CatalogUpdateScope;
use crate::catalog_loader::{CatalogChange, CatalogLoadError, CatalogUpdateHost};

/// A connector of the runtime
pub trait Connector: Sync {
    /// The field of the connection params that holds the params of the connector
    fn params_key(&self) -> &'static str;

    /// The long display name, e.g. `Salesforce Data Cloud`
    fn display_name(&self) -> &'static str;

    /// The params of a new connection
    fn default_params(&self) -> JsonObject;

    /// Do the params of a form of the connector keep its raw rows (`draftRows`)? They belong to the local draft only,
    /// the params that a connection saves leave them out.
    fn has_draft_rows(&self) -> bool {
        false
    }

    /// Does a setup with these params log in on a login page? The others authenticate with their params.
    fn logs_in(&self, params: &JsonObject) -> bool;

    /// Can the statements of a user change the relations of the catalog? Then the connection is asked about those that
    /// a statement touched.
    fn statements_change_relations(&self) -> bool {
        true
    }

    /// The query of the health check of a connection
    fn health_probe(&self) -> &'static str {
        "select 1 as healthy"
    }

    /// The queries that a connection runs at the same time, by the params of its setup. A catalog update waits for
    /// room for another one, a run runs this many statements at once.
    fn max_concurrent_queries(&self, _setup_params: Option<&JsonObject>) -> usize {
        1
    }

    /// Does `TABLESAMPLE` take a number of rows, `tablesample system (1000 rows)`? Then the page offers it for a sample.
    fn samples_table_rows(&self) -> bool {
        true
    }

    /// Does the catalog of a connection outlive the app? Then it is written and restored with the connection.
    fn catalog_is_durable(&self, _params: &JsonObject) -> bool {
        true
    }

    /// The params as a link or a file shares them: without the secrets, the login hint only `with_login_hint`, and
    /// without the rows of a draft. The identity of the database (endpoints, instance URLs, consumer keys) stays.
    fn shared_params(&self, params: &JsonObject, with_login_hint: bool) -> JsonObject;

    /// The params that authenticate a connection: where it connects and as whom, without its scope, what only shapes
    /// its queries and its catalog (e.g. the databases that a Hyper connection attaches). Connections of equal
    /// authentications share one, see `connections::authentication`. None for a connection that authenticates on its
    /// own, e.g. the embedded Hyper.
    fn authentication(&self, params: &JsonObject) -> Option<JsonObject>;

    /// The login hint of the params, e.g. the user that logs in, none if there is none
    fn login_hint(&self, _params: &JsonObject) -> Option<String> {
        None
    }

    /// The protocol that the label of a connection shows, by the params of its setup, e.g. `Http`
    fn label_detail(&self, _setup_params: Option<&JsonObject>) -> &'static str {
        "Http"
    }

    /// Where the database of params is as a label shows it after the name of the connector, e.g. an endpoint. None
    /// for a database that the protocol names, e.g. the embedded Hyper: the label shows the protocol then.
    fn label_location(&self, params: &JsonObject) -> Option<String>;

    /// The database and schema of the relations that unqualified statements create or drop, by the params of the
    /// setup. They match the names that the catalog loader gives the relations of the connection.
    fn catalog_name_defaults(&self, setup_params: Option<&JsonObject>) -> CatalogNameDefaults;

    /// Read the catalog of a connection over a host: all of it, the relations of executed statements or the functions.
    /// What it returns is published, nothing if a catalog of the connector doesn't have the scope. Dropping the future
    /// stops the read.
    fn read_catalog<'a>(
        &'a self,
        details: &ConnectionDetails,
        scope: &CatalogUpdateScope,
        host: &'a dyn CatalogUpdateHost,
        now: Timestamp,
    ) -> LocalBoxFuture<'a, Result<CatalogChange, CatalogLoadError>>;
}

impl ConnectorType {
    /// The implementation of the connector
    pub fn connector(self) -> &'static dyn Connector {
        match self {
            ConnectorType::Hyper => &crate::hyper::connector::HYPER,
            ConnectorType::Trino => &crate::trino::connector::TRINO,
            ConnectorType::SalesforceDataCloud => &crate::salesforce::connector::SALESFORCE_DATA_CLOUD,
            ConnectorType::Dbcom => &crate::salesforce::connector::DBCOM,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connections::CONNECTOR_TYPES;

    #[test]
    fn every_connector_has_a_key_and_a_name_of_its_own() {
        let connectors: Vec<&dyn Connector> = CONNECTOR_TYPES.iter().map(|connector| connector.connector()).collect();
        let mut keys: Vec<&str> = connectors.iter().map(|connector| connector.params_key()).collect();
        let mut names: Vec<&str> = connectors.iter().map(|connector| connector.display_name()).collect();
        keys.sort_unstable();
        keys.dedup();
        names.sort_unstable();
        names.dedup();
        assert_eq!((keys.len(), names.len()), (CONNECTOR_TYPES.len(), CONNECTOR_TYPES.len()));
    }
}
