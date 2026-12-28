//! The channel of a Salesforce connection, shared by every query that runs on the connection.
//!
//! The connection owns the channel from the moment its setup made it ready (`SetupEvent::ChannelReady`): the HTTP
//! API of the Hyper of Data Cloud and the credentials of the login, the core token and the Data Cloud token. The
//! credentials are the one owner of the tokens: the queries and the catalog loader read them through the channel, and
//! the connections of one authentication share them (docs/design/connection_authentication.md). A Data Cloud token
//! about to expire is refreshed once for all of them with the refresh token of the core login: the first caller starts
//! the refresh in a task of its own that runs to its end, the others wait for its outcome.

use std::cell::RefCell;
use std::fmt;
use std::rc::Rc;

use serde_json::Value;

use super::api::{
    data_cloud_access_token_request, form_post, read_core_access_token_response, read_data_cloud_access_token_response,
};
use super::types::{SalesforceConnectionParams, SalesforceCoreAccessToken, SalesforceTokens};
use crate::connections::ConnectorType;
use crate::host::single_flight::SingleFlight;
use crate::host::timeout;
use crate::http::{CancellationToken, Headers, HttpHost, HttpRequest};
use crate::hyper::{HyperChannelContext, HyperHttpChannel};
use crate::time::parse_iso_timestamp;

/// How long before its expiry a Data Cloud token is refreshed
pub const TOKEN_REFRESH_MARGIN_MS: f64 = 60.0 * 1000.0;
/// How long a refresh of the tokens may take, a refresh that takes longer fails
pub const TOKEN_REFRESH_TIMEOUT_MS: f64 = 30.0 * 1000.0;

/// The query setting that makes a query of Database.com see the writes before it, sent as `on`
pub const READ_AFTER_WRITE_DATA_CONSISTENCY: &str = "read_after_write_data_consistency";

/// The outcome of a refresh as the waiting callers see it, the message of a failure
pub type RefreshOutcome = Result<(), String>;

struct CredentialsState {
    /// The tokens of the login
    tokens: SalesforceTokens,
    /// The connected app that refreshes the core token
    params: SalesforceConnectionParams,
}

/// The credentials of a Salesforce login: the tokens and the connected app that refreshes them. The channels of the
/// connections of one authentication hold the same credentials (docs/design/connection_authentication.md), a refresh
/// runs once for all of them. Clones refer to the same credentials.
#[derive(Clone)]
pub struct SalesforceCredentials {
    state: Rc<RefCell<CredentialsState>>,
    /// The refresh of the tokens
    refresh: SingleFlight<RefreshOutcome>,
}

impl SalesforceCredentials {
    /// The credentials of a login with its tokens
    pub fn new(params: &SalesforceConnectionParams, tokens: SalesforceTokens) -> Self {
        let state = CredentialsState { tokens, params: params.clone() };
        Self { state: Rc::new(RefCell::new(state)), refresh: SingleFlight::default() }
    }

    /// The tokens as they are now
    pub fn tokens(&self) -> SalesforceTokens {
        self.state.borrow().tokens.clone()
    }

    /// The params of the connected app of the login
    pub fn params(&self) -> SalesforceConnectionParams {
        self.state.borrow().params.clone()
    }

    /// The headers of every request to the Hyper of Data Cloud: the tenant as the audience and the Data Cloud JWT
    pub fn auth(&self) -> Headers {
        let state = self.state.borrow();
        let jwt = &state.tokens.data_cloud.jwt;
        let audience = jwt.payload.get("audienceTenantId").and_then(Value::as_str).filter(|_| !jwt.raw.is_empty());
        Headers::from_pairs([
            ("audience", audience.unwrap_or_default().to_string()),
            ("authorization", format!("Bearer {}", jwt.raw)),
        ])
    }

    /// Does the Data Cloud token expire soon? A token without a readable expiry never does.
    fn expires_soon(&self, now: f64) -> bool {
        let state = self.state.borrow();
        parse_iso_timestamp(&state.tokens.data_cloud.expires_at)
            .is_some_and(|expires_at| expires_at as f64 - now <= TOKEN_REFRESH_MARGIN_MS)
    }

    /// Make sure that the tokens are fresh before a caller uses them. A token about to expire with a refresh token is
    /// refreshed once for every caller. The refresh runs in a task of its own that runs to its end, so a caller that
    /// stops waiting never drops a refresh that others wait for. Fails with the message of a failed refresh, the old
    /// tokens stay.
    pub async fn fresh<H: HttpHost>(&self, host: &Rc<H>) -> RefreshOutcome {
        if !self.expires_soon(host.now()) {
            return Ok(());
        }
        if let Some(running) = self.refresh.running() {
            return running.await;
        }
        let core = self.tokens().core;
        if core.refresh_token.as_deref().is_none_or(str::is_empty) {
            return Ok(());
        }
        let (credentials, task_host) = (self.clone(), host.clone());
        let task = async move {
            let tokens = timeout(&*task_host, TOKEN_REFRESH_TIMEOUT_MS, credentials.refresh_tokens(&task_host, core))
                .await
                .unwrap_or_else(|| Err("The refresh of the Salesforce tokens timed out".to_string()))?;
            credentials.state.borrow_mut().tokens = tokens;
            Ok(())
        };
        self.refresh.start(&**host, task).await
    }

    /// Refresh the core token and exchange it for a new Data Cloud token
    async fn refresh_tokens<H: HttpHost>(
        &self,
        host: &Rc<H>,
        core: SalesforceCoreAccessToken,
    ) -> Result<SalesforceTokens, String> {
        let params = self.params();
        let request = core_refresh_request(&params, &core);
        let response = host
            .fetch(request.clone(), &CancellationToken::new())
            .await
            .map_err(|error| error.message().to_string())?;
        let mut refreshed =
            read_core_access_token_response(&request, &response, host.now()).map_err(|error| error.message)?;
        // A server that doesn't rotate refresh tokens keeps the one of the login
        if refreshed.refresh_token.is_none() {
            refreshed.refresh_token = core.refresh_token;
        }
        let request = data_cloud_access_token_request(&refreshed);
        let response = host
            .fetch(request.clone(), &CancellationToken::new())
            .await
            .map_err(|error| error.message().to_string())?;
        let data_cloud =
            read_data_cloud_access_token_response(&request, &response, host.now()).map_err(|error| error.message)?;
        Ok(SalesforceTokens { core: refreshed, data_cloud })
    }

    /// Do two values refer to the same credentials?
    pub fn same(&self, other: &SalesforceCredentials) -> bool {
        Rc::ptr_eq(&self.state, &other.state)
    }
}

/// The channel of a Salesforce connection: the Hyper of Data Cloud with the scope of the connection, and the
/// credentials of its login. Clones refer to the same channel.
#[derive(Clone)]
pub struct SharedSalesforceChannel {
    /// The HTTP API of the Hyper of Data Cloud, with the databases that the connection attaches
    hyper: HyperHttpChannel,
    /// The credentials of the login, shared with the connections of the same authentication
    credentials: SalesforceCredentials,
}

impl SharedSalesforceChannel {
    /// The channel of a connection with the tokens of a login of its own, see `with_credentials`
    pub fn new(
        connector: ConnectorType,
        params: &SalesforceConnectionParams,
        tokens: SalesforceTokens,
    ) -> Result<Self, String> {
        Self::with_credentials(connector, params, SalesforceCredentials::new(params, tokens))
    }

    /// The channel of a connection with the credentials of a login: the Hyper of the Data Cloud tenant, the Hyper Cloud
    /// database of a Database.com connection. Database.com reads its own writes: every query sets
    /// `read_after_write_data_consistency`.
    pub fn with_credentials(
        connector: ConnectorType,
        params: &SalesforceConnectionParams,
        credentials: SalesforceCredentials,
    ) -> Result<Self, String> {
        let context = if connector == ConnectorType::Dbcom {
            let attached_databases = vec![params.hyper_cloud_database()];
            let mut query_parameters = serde_json::Map::new();
            query_parameters.insert(READ_AFTER_WRITE_DATA_CONSISTENCY.to_string(), Value::String("on".to_string()));
            HyperChannelContext { attached_databases, query_parameters, ..Default::default() }
        } else {
            HyperChannelContext::default()
        };
        let mut endpoint = serde_json::Map::new();
        endpoint.insert("endpoint".to_string(), Value::String(credentials.tokens().data_cloud.instance_url));
        let hyper = HyperHttpChannel::connect(&endpoint, context, None).map_err(|error| error.message())?;
        Ok(Self { hyper, credentials })
    }

    /// The HTTP API of the Hyper of Data Cloud
    pub fn hyper(&self) -> HyperHttpChannel {
        self.hyper.clone()
    }

    /// The credentials of the login
    pub fn credentials(&self) -> &SalesforceCredentials {
        &self.credentials
    }

    /// The tokens as they are now
    pub fn tokens(&self) -> SalesforceTokens {
        self.credentials.tokens()
    }

    /// The headers of every request to the Hyper of Data Cloud, see `SalesforceCredentials::auth`
    pub fn auth(&self) -> Headers {
        self.credentials.auth()
    }

    /// Make sure that the tokens are fresh before a caller uses them, see `SalesforceCredentials::fresh`
    pub async fn fresh<H: HttpHost>(&self, host: &Rc<H>) -> RefreshOutcome {
        self.credentials.fresh(host).await
    }
}

/// The request that refreshes the core token with the refresh token of the login
fn core_refresh_request(params: &SalesforceConnectionParams, core: &SalesforceCoreAccessToken) -> HttpRequest {
    let instance = core.instance_url.as_deref().filter(|url| !url.is_empty()).unwrap_or(params.instance_url.as_str());
    let mut pairs = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", core.refresh_token.as_deref().unwrap_or_default()),
        ("client_id", params.app_consumer_key.as_str()),
        ("format", "json"),
    ];
    if !params.app_consumer_secret.is_empty() {
        pairs.push(("client_secret", params.app_consumer_secret.as_str()));
    }
    form_post(format!("{instance}/services/oauth2/token"), &pairs)
}

/// Two values are equal if they refer to the same channel: the same credentials and the same Hyper
impl PartialEq for SharedSalesforceChannel {
    fn eq(&self, other: &Self) -> bool {
        self.credentials.same(&other.credentials) && self.hyper == other.hyper
    }
}

/// Names the endpoint only, never the tokens
impl fmt::Debug for SharedSalesforceChannel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let endpoint = self
            .credentials
            .state
            .try_borrow()
            .map(|state| state.tokens.data_cloud.instance_url.clone())
            .unwrap_or_default();
        f.debug_struct("SharedSalesforceChannel").field("endpoint", &endpoint).finish()
    }
}
