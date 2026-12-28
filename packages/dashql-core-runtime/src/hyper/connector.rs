//! The Hyper connector: the embedded Hyper of the platform (protocol `WASM`) and Hyper servers over HTTP, gRPC or a
//! link, see `connections::connector`.

use futures_util::future::LocalBoxFuture;
use serde_json::{json, Value};

use crate::catalog_loader::hyper::HyperCatalogUpdate;
use crate::catalog_loader::{CatalogChange, CatalogLoadError, CatalogUpdateHost};
use crate::connections::connector::Connector;
use crate::connections::sharing::without;
use crate::connections::{
    object, CatalogNameDefaults, CatalogUpdateScope, ConnectionDetails, JsonObject, Timestamp, DEFAULT_DATABASE_NAME,
    HYPER_DEFAULT_SCHEMA,
};
use crate::hyper::HyperProtocol;

/// The Hyper connector
pub struct HyperConnector;

/// The Hyper connector of the runtime
pub static HYPER: HyperConnector = HyperConnector;

/// Do params name a Hyper server rather than the embedded Hyper?
fn is_server(params: Option<&JsonObject>) -> bool {
    HyperProtocol::of_params(params) != HyperProtocol::Wasm
}

impl Connector for HyperConnector {
    fn params_key(&self) -> &'static str {
        "hyper"
    }

    fn display_name(&self) -> &'static str {
        "Hyper"
    }

    fn default_params(&self) -> JsonObject {
        object(json!({
            "protocol": HyperProtocol::Wasm.name(),
            "endpoint": "",
            "tls": { "clientKeyPath": "", "clientCertPath": "", "caCertsPath": "" },
        }))
    }

    fn has_draft_rows(&self) -> bool {
        true
    }

    /// A server authenticates with its headers or the token of a link
    fn logs_in(&self, _params: &JsonObject) -> bool {
        false
    }

    /// A Hyper server runs four queries at once, the embedded Hyper one
    fn max_concurrent_queries(&self, setup_params: Option<&JsonObject>) -> usize {
        if is_server(setup_params) {
            4
        } else {
            1
        }
    }

    /// The embedded Hyper starts with a new database, its catalog is neither written nor restored
    fn catalog_is_durable(&self, params: &JsonObject) -> bool {
        is_server(Some(params))
    }

    /// Arbitrary headers and query parameters may carry credentials under any name, they go with the paths of TLS
    fn shared_params(&self, params: &JsonObject, _with_login_hint: bool) -> JsonObject {
        let mut hyper = without(params, &["draftRows", "metadata", "queryParameters"]);
        hyper.insert("tls".into(), json!({ "clientKeyPath": "", "clientCertPath": "", "caCertsPath": "" }));
        hyper
    }

    fn label_detail(&self, setup_params: Option<&JsonObject>) -> &'static str {
        match HyperProtocol::of_params(setup_params) {
            HyperProtocol::Wasm => "Wasm",
            HyperProtocol::V3Grpc => "gRPC",
            HyperProtocol::V3Http => "Http",
            HyperProtocol::V3HttpLink => "Link",
        }
    }

    /// A server by its protocol, endpoint, TLS and headers. The embedded Hyper has nothing to authenticate, the Hyper
    /// of a link authenticates with the token of its link.
    fn authentication(&self, params: &JsonObject) -> Option<JsonObject> {
        match HyperProtocol::of_params(Some(params)) {
            HyperProtocol::V3Grpc | HyperProtocol::V3Http => {
                Some(without(params, &["attachedDatabases", "queryParameters"]))
            }
            HyperProtocol::Wasm | HyperProtocol::V3HttpLink => None,
        }
    }

    /// The endpoint of a server, none for the embedded Hyper
    fn label_location(&self, params: &JsonObject) -> Option<String> {
        is_server(Some(params)).then(|| params.get("endpoint").and_then(Value::as_str).unwrap_or("").to_string())
    }

    /// Unqualified names resolve against the first attached database
    fn catalog_name_defaults(&self, setup_params: Option<&JsonObject>) -> CatalogNameDefaults {
        let attached = setup_params.and_then(|params| params.get("attachedDatabases"));
        let first = attached.and_then(Value::as_array).and_then(|attached| attached.first());
        let database_name = match first {
            Some(first) => first.get("alias").and_then(Value::as_str).unwrap_or(""),
            None => DEFAULT_DATABASE_NAME,
        };
        CatalogNameDefaults { database_name: database_name.to_string(), schema_name: HYPER_DEFAULT_SCHEMA.to_string() }
    }

    fn read_catalog<'a>(
        &'a self,
        details: &ConnectionDetails,
        scope: &CatalogUpdateScope,
        host: &'a dyn CatalogUpdateHost,
        now: Timestamp,
    ) -> LocalBoxFuture<'a, Result<CatalogChange, CatalogLoadError>> {
        let setup_params = details.setup_params.clone().unwrap_or_default();
        let update = HyperCatalogUpdate::of_hyper(&setup_params, scope.clone(), now);
        Box::pin(async move { update.read(host).await })
    }
}
