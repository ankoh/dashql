//! The authentication of a connection: where it connects and as whom. Connections of one authentication share it, see
//! docs/wip/connection_authentication.md: connecting one connects them all, and an OAuth flow runs once for them.
//!
//! The authentication is derived from the params and never stored. It keeps the secrets, connections share an
//! authentication only if they would authenticate alike. Data Cloud and Database.com log in to Salesforce alike, a
//! connection of either shares the login with the other.

use serde_json::Value;

use super::params::{ConnectorType, JsonObject};
use super::registry::ConnectionRegistry;
use super::{ConnectionHealth, ConnectionState};
use crate::salesforce::SalesforceCredentials;
use crate::trino::TrinoCredentials;

/// The field of the authentication that names the login of its connector
fn authentication_key(connector: ConnectorType) -> &'static str {
    match connector {
        ConnectorType::SalesforceDataCloud | ConnectorType::Dbcom => "salesforce",
        _ => connector.connector().params_key(),
    }
}

/// The authentication of the params of a connector, none for a connection that authenticates on its own. Two
/// connections share an authentication if theirs are equal.
pub fn connection_authentication(connector: ConnectorType, params: &JsonObject) -> Option<Value> {
    let authentication = connector.connector().authentication(params)?;
    let mut out = JsonObject::new();
    out.insert(authentication_key(connector).to_string(), Value::Object(authentication));
    Some(Value::Object(out))
}

/// The authentication of a connection by its params
fn authentication_of(state: &ConnectionState) -> Option<Value> {
    connection_authentication(state.connector_type(), &state.params().params)
}

/// The credentials of a login that the channel of a connection holds, which the connections of its authentication share
#[derive(Clone)]
pub enum SharedCredentials {
    /// The tokens of a Salesforce login
    Salesforce(SalesforceCredentials),
    /// The OAuth access token of a Trino login
    Trino(TrinoCredentials),
}

impl ConnectionRegistry {
    /// The other connections of the authentication of a connection, in the order of registration. None of a
    /// connection that authenticates on its own.
    pub fn authentication_siblings(&self, connection_id: &str) -> Vec<String> {
        let Some(authentication) = self.get(connection_id).and_then(|c| authentication_of(&c.state.borrow())) else {
            return Vec::new();
        };
        self.connections()
            .filter(|(id, _)| *id != connection_id)
            .filter(|(_, connection)| authentication_of(&connection.state.borrow()).as_ref() == Some(&authentication))
            .map(|(id, _)| id.to_string())
            .collect()
    }

    /// The credentials of the login of a connection that an online connection of its authentication holds. None if no
    /// connection of the authentication is online, or if its login holds no credentials: a Hyper server or basic auth
    /// of Trino authenticate with their params.
    pub fn shared_credentials(&self, connection_id: &str) -> Option<SharedCredentials> {
        self.authentication_siblings(connection_id).iter().find_map(|sibling| {
            let state = self.get(sibling)?.state.borrow();
            if state.health() != ConnectionHealth::Online {
                return None;
            }
            let channel = state.details().channel.as_ref()?;
            if let Some(salesforce) = channel.salesforce() {
                return Some(SharedCredentials::Salesforce(salesforce.credentials().clone()));
            }
            let trino = channel.trino()?;
            trino.access_token().map(|_| SharedCredentials::Trino(trino.credentials().clone()))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn params(value: Value) -> JsonObject {
        value.as_object().cloned().unwrap()
    }

    fn authentication(connector: ConnectorType, value: Value) -> Option<Value> {
        connection_authentication(connector, &params(value))
    }

    #[test]
    fn hyper_servers_share_an_authentication_across_their_attached_databases() {
        let server = |databases: Value| {
            authentication(
                ConnectorType::Hyper,
                json!({ "protocol": "V3_HTTP", "endpoint": "https://hyper", "metadata": { "x": "1" },
                        "attachedDatabases": databases, "queryParameters": { "lc_time": "en_US" } }),
            )
        };
        let sales = server(json!([{ "path": "sales.hyper", "alias": "sales" }]));
        assert!(sales.is_some());
        assert_eq!(sales, server(json!([{ "path": "hr.hyper", "alias": "hr" }])));
        assert_eq!(sales, server(json!([])));
        // The headers of the requests are part of it, they may carry the credentials
        let other = authentication(
            ConnectorType::Hyper,
            json!({ "protocol": "V3_HTTP", "endpoint": "https://hyper", "metadata": { "x": "2" } }),
        );
        assert_ne!(sales, other);
    }

    #[test]
    fn the_embedded_hyper_and_links_authenticate_on_their_own() {
        assert_eq!(authentication(ConnectorType::Hyper, json!({ "protocol": "WASM" })), None);
        assert_eq!(authentication(ConnectorType::Hyper, json!({})), None);
        assert_eq!(
            authentication(ConnectorType::Hyper, json!({ "protocol": "V3_HTTP_LINK", "endpoint": "https://link" })),
            None
        );
    }

    #[test]
    fn trino_shares_an_authentication_across_catalogs_and_defaults() {
        let trino = |catalog: &str| {
            authentication(
                ConnectorType::Trino,
                json!({ "endpoint": "https://trino", "auth": { "basic": { "username": "u", "secret": "s" } },
                        "defaultCatalog": catalog, "defaultSchema": "public", "catalogs": [catalog] }),
            )
        };
        assert_eq!(trino("tpch"), trino("iceberg"));
        let other_secret = authentication(
            ConnectorType::Trino,
            json!({ "endpoint": "https://trino", "auth": { "basic": { "username": "u", "secret": "t" } } }),
        );
        assert_ne!(trino("tpch"), other_secret);
    }

    #[test]
    fn data_cloud_and_database_com_share_the_login_of_an_org() {
        let login = json!({ "instanceUrl": "https://org", "appConsumerKey": "key", "login": "me@org" });
        let mut dbcom = login.clone();
        dbcom["databaseName"] = json!("lakehouse");
        let data_cloud = authentication(ConnectorType::SalesforceDataCloud, login.clone());
        assert!(data_cloud.is_some());
        assert_eq!(data_cloud, authentication(ConnectorType::Dbcom, dbcom));
        let mut other_login = login;
        other_login["login"] = json!("you@org");
        assert_ne!(data_cloud, authentication(ConnectorType::SalesforceDataCloud, other_login));
    }

    fn state(id: &str, connector: ConnectorType, value: Value) -> ConnectionState {
        ConnectionState::from_params(id, super::super::ConnectionParams { connector, params: params(value) }, 0.0)
    }

    fn hyper(id: &str, endpoint: &str, database: &str) -> ConnectionState {
        state(
            id,
            ConnectorType::Hyper,
            json!({ "protocol": "V3_HTTP", "endpoint": endpoint, "attachedDatabases": [{ "path": database }] }),
        )
    }

    #[test]
    fn the_registry_finds_the_connections_of_an_authentication() {
        let mut registry = ConnectionRegistry::default();
        registry.insert(hyper("sales", "https://hyper", "sales.hyper")).unwrap();
        registry.insert(hyper("other-server", "https://other", "sales.hyper")).unwrap();
        registry.insert(hyper("hr", "https://hyper", "hr.hyper")).unwrap();
        registry.insert(state("embedded", ConnectorType::Hyper, json!({ "protocol": "WASM" }))).unwrap();
        registry.insert(state("embedded-2", ConnectorType::Hyper, json!({ "protocol": "WASM" }))).unwrap();
        assert_eq!(registry.authentication_siblings("sales"), ["hr"]);
        assert_eq!(registry.authentication_siblings("hr"), ["sales"]);
        assert!(registry.authentication_siblings("other-server").is_empty());
        // The embedded Hyper authenticates on its own
        assert!(registry.authentication_siblings("embedded").is_empty());
        assert!(registry.authentication_siblings("unknown").is_empty());
        // A Hyper server authenticates with its params, there are no credentials to share
        assert!(registry.shared_credentials("sales").is_none());
    }

    #[test]
    fn the_registry_shares_the_credentials_of_an_online_salesforce_login() {
        use crate::connections::{ConnectionAction, SalesforceAction};
        use crate::salesforce::{
            SalesforceConnectionParams, SalesforceCoreAccessToken, SalesforceDataCloudAccessToken, SalesforceTokens,
            SharedSalesforceChannel,
        };
        let login = json!({ "instanceUrl": "https://org", "appConsumerKey": "key", "login": "me@org" });
        let mut dbcom = login.clone();
        dbcom["databaseName"] = json!("lakehouse");
        let mut registry = ConnectionRegistry::default();
        registry.insert(state("data-cloud", ConnectorType::SalesforceDataCloud, login.clone())).unwrap();
        registry.insert(state("dbcom", ConnectorType::Dbcom, dbcom)).unwrap();
        assert_eq!(registry.authentication_siblings("dbcom"), ["data-cloud"]);
        assert!(registry.shared_credentials("dbcom").is_none(), "no connection is online");

        let tokens = SalesforceTokens {
            core: SalesforceCoreAccessToken::default(),
            data_cloud: SalesforceDataCloudAccessToken {
                instance_url: "https://tenant.c360a.salesforce.com".into(),
                ..Default::default()
            },
        };
        let sf_params = SalesforceConnectionParams::from_object(&params(login));
        let channel =
            SharedSalesforceChannel::new(ConnectorType::SalesforceDataCloud, &sf_params, tokens).expect("a channel");
        for action in [
            ConnectionAction::Salesforce(SalesforceAction::ChannelReady(channel.clone())),
            ConnectionAction::HealthCheckSucceeded,
        ] {
            registry.apply("data-cloud", action, 0.0).unwrap();
        }
        let Some(SharedCredentials::Salesforce(credentials)) = registry.shared_credentials("dbcom") else {
            panic!("the credentials of the Data Cloud login");
        };
        assert!(credentials.same(channel.credentials()));
        // The online connection itself has no other connection that holds credentials
        assert!(registry.shared_credentials("data-cloud").is_none());
    }
}
