//! The Salesforce connectors, see `connections::connector`: Salesforce Data Cloud, and Database.com, which logs in like
//! Salesforce and queries the Hyper of a Hyper Cloud database.

use futures_util::future::LocalBoxFuture;
use serde_json::{json, Value};

use crate::catalog_loader::hyper::HyperCatalogUpdate;
use crate::catalog_loader::salesforce::read_salesforce_catalog;
use crate::catalog_loader::{CatalogChange, CatalogLoadError, CatalogUpdateHost};
use crate::connections::connector::Connector;
use crate::connections::sharing::without;
use crate::connections::{
    object, CatalogNameDefaults, CatalogUpdateScope, ConnectionDetails, ConnectorType, JsonObject, Timestamp,
    HYPER_CLOUD_DEFAULT_DATABASE_NAME, SALESFORCE_CATALOG_DATABASE, SALESFORCE_CATALOG_SCHEMA,
};

/// A Salesforce connector
pub struct SalesforceConnector {
    connector_type: ConnectorType,
}

/// The Salesforce Data Cloud connector of the runtime
pub static SALESFORCE_DATA_CLOUD: SalesforceConnector =
    SalesforceConnector { connector_type: ConnectorType::SalesforceDataCloud };

/// The Database.com connector of the runtime
pub static DBCOM: SalesforceConnector = SalesforceConnector { connector_type: ConnectorType::Dbcom };

impl SalesforceConnector {
    fn is_dbcom(&self) -> bool {
        self.connector_type == ConnectorType::Dbcom
    }
}

impl Connector for SalesforceConnector {
    fn params_key(&self) -> &'static str {
        if self.is_dbcom() {
            "dbcom"
        } else {
            "salesforce"
        }
    }

    fn display_name(&self) -> &'static str {
        if self.is_dbcom() {
            "Database.com"
        } else {
            "Salesforce Data Cloud"
        }
    }

    /// Data Cloud only reads, a Hyper Cloud database of Database.com is written as well
    fn default_params(&self) -> JsonObject {
        let mut params =
            object(json!({ "instanceUrl": "", "appConsumerKey": "", "appConsumerSecret": "", "login": "" }));
        if self.is_dbcom() {
            params.insert("databaseName".to_string(), json!(HYPER_CLOUD_DEFAULT_DATABASE_NAME));
        }
        params
    }

    fn logs_in(&self, _params: &JsonObject) -> bool {
        true
    }

    /// Nothing that runs on Data Cloud changes its relations, and it has no lookup for them
    fn statements_change_relations(&self) -> bool {
        self.is_dbcom()
    }

    /// The secret of the connected app goes, the login is the login hint
    fn shared_params(&self, params: &JsonObject, with_login_hint: bool) -> JsonObject {
        let mut salesforce = params.clone();
        salesforce.insert("appConsumerSecret".into(), json!(""));
        if !with_login_hint {
            salesforce.insert("login".into(), json!(""));
        }
        salesforce
    }

    /// The org, the connected app and the login, without the Hyper Cloud database of Database.com
    fn authentication(&self, params: &JsonObject) -> Option<JsonObject> {
        Some(without(params, &["databaseName"]))
    }

    /// The login, none if it is empty
    fn login_hint(&self, params: &JsonObject) -> Option<String> {
        params.get("login").and_then(Value::as_str).filter(|login| !login.is_empty()).map(str::to_string)
    }

    /// Data Cloud and a Hyper Cloud database of Database.com run four queries at once
    fn max_concurrent_queries(&self, _setup_params: Option<&JsonObject>) -> usize {
        4
    }

    fn label_location(&self, params: &JsonObject) -> Option<String> {
        Some(params.get("instanceUrl").and_then(Value::as_str).unwrap_or("").to_string())
    }

    fn catalog_name_defaults(&self, _setup_params: Option<&JsonObject>) -> CatalogNameDefaults {
        CatalogNameDefaults {
            database_name: SALESFORCE_CATALOG_DATABASE.to_string(),
            schema_name: SALESFORCE_CATALOG_SCHEMA.to_string(),
        }
    }

    /// Data Cloud reads its metadata over the API and refreshes in full, Database.com queries the Hyper of its Hyper
    /// Cloud database
    fn read_catalog<'a>(
        &'a self,
        details: &ConnectionDetails,
        scope: &CatalogUpdateScope,
        host: &'a dyn CatalogUpdateHost,
        now: Timestamp,
    ) -> LocalBoxFuture<'a, Result<CatalogChange, CatalogLoadError>> {
        if self.is_dbcom() {
            let setup_params = details.setup_params.clone().unwrap_or_default();
            let update = HyperCatalogUpdate::of_dbcom(&setup_params, scope.clone(), now);
            Box::pin(async move { update.read(host).await })
        } else if *scope == CatalogUpdateScope::Functions {
            // Data Cloud has the bundled functions, they don't change
            Box::pin(async { Ok(CatalogChange::default()) })
        } else {
            Box::pin(read_salesforce_catalog(host))
        }
    }
}
