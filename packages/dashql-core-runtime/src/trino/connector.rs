//! The Trino connector, see `connections::connector`.

use futures_util::future::LocalBoxFuture;
use serde_json::{json, Value};

use crate::catalog_loader::trino::TrinoCatalogUpdate;
use crate::catalog_loader::{CatalogChange, CatalogLoadError, CatalogUpdateHost};
use crate::connections::connector::Connector;
use crate::connections::sharing::without;
use crate::connections::{
    object, trino_session_defaults, CatalogNameDefaults, CatalogUpdateScope, ConnectionDetails, JsonObject, Timestamp,
};
use crate::js::is_truthy;
use crate::trino::protocol::{TrinoAuthType, TrinoChannel};

/// The Trino connector
pub struct TrinoConnector;

/// The Trino connector of the runtime
pub static TRINO: TrinoConnector = TrinoConnector;

impl Connector for TrinoConnector {
    fn params_key(&self) -> &'static str {
        "trino"
    }

    fn display_name(&self) -> &'static str {
        "Trino"
    }

    fn default_params(&self) -> JsonObject {
        object(json!({ "endpoint": "", "catalogs": [], "auth": { "authType": "AUTH_BASIC" } }))
    }

    fn has_draft_rows(&self) -> bool {
        true
    }

    /// OAuth logs in, basic auth doesn't
    fn logs_in(&self, params: &JsonObject) -> bool {
        TrinoChannel::from_params(params).auth.auth_type == TrinoAuthType::OAuth
    }

    fn health_probe(&self) -> &'static str {
        "select 1"
    }

    /// Trino samples a percentage of a table only
    fn samples_table_rows(&self) -> bool {
        false
    }

    /// The basic-auth secret goes, the user name is the login hint. Request headers may carry credentials.
    fn shared_params(&self, params: &JsonObject, with_login_hint: bool) -> JsonObject {
        let mut trino = without(params, &["draftRows", "metadata"]);
        let mut auth = params.get("auth").and_then(Value::as_object).cloned().unwrap_or_default();
        if let Some(basic) = auth.get("basic").filter(|basic| is_truthy(basic)) {
            let mut basic = basic.as_object().cloned().unwrap_or_default();
            basic.insert("secret".into(), json!(""));
            if !with_login_hint {
                basic.insert("username".into(), json!(""));
            }
            auth.insert("basic".into(), Value::Object(basic));
        }
        trino.insert("auth".into(), Value::Object(auth));
        trino
    }

    /// The endpoint, the auth and the headers, without the catalogs and the defaults of the requests
    fn authentication(&self, params: &JsonObject) -> Option<JsonObject> {
        Some(without(params, &["defaultCatalog", "defaultSchema", "catalogs", "catalogName", "schemaNames"]))
    }

    /// The user of basic auth, none if it is empty
    fn login_hint(&self, params: &JsonObject) -> Option<String> {
        params
            .get("auth")
            .and_then(|auth| auth.pointer("/basic/username"))
            .and_then(Value::as_str)
            .filter(|username| !username.is_empty())
            .map(str::to_string)
    }

    fn label_location(&self, params: &JsonObject) -> Option<String> {
        Some(params.get("endpoint").and_then(Value::as_str).unwrap_or("").to_string())
    }

    /// The relations of statements get the defaults of the requests
    fn catalog_name_defaults(&self, setup_params: Option<&JsonObject>) -> CatalogNameDefaults {
        let defaults = setup_params.map(trino_session_defaults).unwrap_or_default();
        CatalogNameDefaults {
            database_name: defaults.catalog.unwrap_or_default(),
            schema_name: defaults.schema.unwrap_or_default(),
        }
    }

    fn read_catalog<'a>(
        &'a self,
        details: &ConnectionDetails,
        scope: &CatalogUpdateScope,
        host: &'a dyn CatalogUpdateHost,
        _now: Timestamp,
    ) -> LocalBoxFuture<'a, Result<CatalogChange, CatalogLoadError>> {
        let relations = match scope {
            CatalogUpdateScope::All => None,
            CatalogUpdateScope::Relations(relations) => Some(relations.clone()),
            // Trino reports no functions
            CatalogUpdateScope::Functions => return Box::pin(async { Ok(CatalogChange::default()) }),
        };
        let setup_params = details.setup_params.clone().unwrap_or_default();
        let update = TrinoCatalogUpdate::new(&setup_params, relations);
        Box::pin(async move { update.read(host).await })
    }
}
