//! The setup of a Salesforce or Database.com connection.
//!
//! The host generates the PKCE challenge and the flow id, opens the authorization page through the redirect page of the
//! app and hands back its callback. The login (`authenticate_salesforce`) exchanges the code for the core token, reads
//! the user info and exchanges the core token for the Data Cloud token over fetch. The setup of a connection hands the
//! channel with the tokens to the connection, the login of the shell has no connection and takes the tokens.

use std::cell::Cell;
use std::rc::Rc;

use super::{OAuthEvents, SetupFailure, SetupHost, CANCELLED_MESSAGE};
use crate::connections::{ConnectionChannel, ConnectionStatus, ConnectorType, DetailedError, JsonObject, SetupEvent};
use crate::executor::HostValue;
use crate::host::{HostError, LogLevel};
use crate::http::CancellationToken;
use crate::salesforce::api::{
    core_access_token_request, core_user_info_request, data_cloud_access_token_request,
    read_core_access_token_response, read_core_user_info_response, read_data_cloud_access_token_response,
    SalesforceError,
};
use crate::salesforce::auth::{
    build_salesforce_authorization_url, salesforce_oauth_state, validate_salesforce_oauth_callback_state,
    OAuthFlowEvent, OAuthState,
};
use crate::salesforce::{
    SalesforceConnectionParams, SalesforceCoreUserInfo, SalesforceCredentials, SalesforceOAuthConfig, SalesforceTokens,
    SharedSalesforceChannel,
};

/// The target of the log messages of the setup
const LOG_TARGET: &str = "salesforce_setup";

/// The tokens of a login, without a channel
#[derive(Debug, Clone, PartialEq)]
pub struct SalesforceAuthentication {
    pub tokens: SalesforceTokens,
    pub user_info: Option<SalesforceCoreUserInfo>,
}

/// Log in to Salesforce and get the tokens, without a channel: the PKCE challenge, the authorization in the OAuth flow
/// of the platform, the core token, the user info and the Data Cloud token. We use the web server flow with PKCE and
/// without a consumer secret: never embed the secret of an External Client App. The PKCE verifier and the code stay
/// here, the host learns only that they arrived.
pub async fn authenticate_salesforce<H: SetupHost>(
    host: Rc<H>,
    params: JsonObject,
    config: SalesforceOAuthConfig,
    force_relogin: bool,
    cancellation: CancellationToken,
) -> Result<SalesforceAuthentication, SetupFailure> {
    let reached = |status: ConnectionStatus| host.report(SetupEvent::Reached(status));
    let log = |level: LogLevel, message: &str, details: &[(&str, &str)]| {
        let mut pairs: Vec<(&str, &str)> = vec![("target", LOG_TARGET)];
        pairs.extend_from_slice(details);
        host.log(level, message, &pairs);
    };
    let cancel = || {
        host.report(cancelled());
        log(LogLevel::Info, "Cancelled OAuth flow", &[]);
        SetupFailure::cancelled()
    };
    let fail = |error: SalesforceError, value: Option<HostValue>| {
        host.report(failed(&error.message));
        if let Some(diagnostics) = &error.diagnostics {
            let status = diagnostics.status.map(|status| status.to_string());
            let mut details = vec![("oauthResponse", diagnostics.oauth_response.as_str())];
            details.extend(diagnostics.endpoint.as_deref().map(|endpoint| ("endpoint", endpoint)));
            details.extend(status.as_deref().map(|status| ("status", status)));
            log(LogLevel::Warn, &diagnostics.message, &details);
        }
        log(LogLevel::Warn, "Failed OAuth flow", &[("error", &error.message)]);
        SetupFailure::failed(error.message).with_value(value)
    };
    let fail_host = |error: HostError| fail(SalesforceError::new(error.message()), error.value().cloned());

    host.report(SetupEvent::Started { status: ConnectionStatus::AuthStarted, params: params.clone() });
    if cancellation.is_cancelled() {
        return Err(cancel());
    }
    if config.oauth_redirect.is_empty() {
        return Err(fail(SalesforceError::new("missing oauth redirect url"), None));
    }

    // The PKCE challenge and the flow id, which binds the callback to this flow: a flow without one fails
    reached(ConnectionStatus::PkceGenerationStarted);
    let pkce = match cancellation.run(host.generate_pkce()).await {
        None => return Err(cancel()),
        Some(Err(error)) => return Err(fail_host(error)),
        Some(Ok(pkce)) => pkce,
    };
    let now = host.now();
    let flow_id = match host.random_id() {
        Ok(flow_id) if !flow_id.is_empty() => flow_id,
        Ok(_) => return Err(fail(SalesforceError::new("The platform generated no flow id for the OAuth flow"), None)),
        Err(error) => return Err(fail_host(error)),
    };
    let sf_params = SalesforceConnectionParams::from_object(&params);
    let flow = host.flow_info();
    let state = salesforce_oauth_state(&sf_params, &flow, &flow_id, now as i64);
    let url = build_salesforce_authorization_url(&sf_params, &config, &pkce, &state, force_relogin)
        .map_err(|error| fail(error, None))?;
    reached(ConnectionStatus::PkceGenerated);
    let (parameters, logged_state) = logged_authorization(&sf_params, &config, &state, force_relogin);
    let endpoint = url.split_once('?').map_or(url.as_str(), |(endpoint, _)| endpoint);
    log(
        LogLevel::Info,
        "Opening Salesforce OAuth authorization URL",
        &[
            ("endpoint", endpoint),
            ("flowVariant", &flow.redirect_variant),
            ("authorizationParameters", &parameters),
            ("oauthState", &logged_state),
        ],
    );

    // The authorization page, the host reports it while the setup waits for the callback
    let awaiting = Rc::new(Cell::new(true));
    let events: OAuthEvents = {
        let host = host.clone();
        let awaiting = awaiting.clone();
        Rc::new(move |event| {
            if !awaiting.get() {
                return;
            }
            let status = match event {
                OAuthFlowEvent::ExternalBrowserOpened => ConnectionStatus::WaitingForOAuthCodeViaLink,
                OAuthFlowEvent::WindowOpened => ConnectionStatus::WaitingForOAuthCodeViaWindow,
                OAuthFlowEvent::WindowClosed => return,
            };
            host.report(SetupEvent::Reached(status));
        })
    };
    let login = host.authorize_with_redirect_page(&url, &flow_id, events, &cancellation);
    let callback = cancellation.run(login).await;
    awaiting.set(false);
    let now = host.now();
    let callback = match callback {
        None => return Err(cancel()),
        Some(Err(error)) => return Err(fail_host(error)),
        Some(Ok(callback)) => callback,
    };
    validate_salesforce_oauth_callback_state(&callback, &state, now as i64).map_err(|error| fail(error, None))?;
    if let Some(error) = callback.error.filter(|error| !error.is_empty()) {
        let message = callback.error_description.filter(|description| !description.is_empty()).unwrap_or(error);
        return Err(fail(SalesforceError::new(message), None));
    }
    let Some(code) = callback.code.filter(|code| !code.is_empty()) else {
        return Err(fail(SalesforceError::new("OAuth callback did not include an authorization code"), None));
    };

    // The core token for the code
    reached(ConnectionStatus::OAuthCodeReceived);
    reached(ConnectionStatus::AccessTokenRequested);
    let request = core_access_token_request(&config, &sf_params, &code, &pkce.verifier);
    let response = match cancellation.run(host.fetch(request.clone(), &cancellation)).await {
        None => return Err(cancel()),
        Some(Err(error)) => return Err(fail(SalesforceError::new(error.message()), None)),
        Some(Ok(response)) => response,
    };
    let core = read_core_access_token_response(&request, &response, host.now()).map_err(|error| fail(error, None))?;
    reached(ConnectionStatus::CoreAccessTokenReceived);

    // The user info is optional: without it, the login hint is skipped
    let user_info = match cancellation.run(host.fetch(core_user_info_request(&core), &cancellation)).await {
        None => return Err(cancel()),
        Some(Err(error)) => Err(error.message().to_string()),
        Some(Ok(response)) => read_core_user_info_response(&response).map_err(|error| error.message),
    };
    let user_info = match user_info {
        Ok(info) => {
            let account = info.preferred_username.as_ref().or(info.email.as_ref());
            if let Some(account) = account.filter(|account| !account.is_empty()) {
                host.report(SetupEvent::LoggedInAs(account.clone()));
            }
            Some(info)
        }
        Err(error) => {
            log(LogLevel::Info, "Could not resolve core user info; login hint will be skipped", &[("error", &error)]);
            None
        }
    };

    // The Data Cloud token for the core token
    reached(ConnectionStatus::DataCloudTokenRequested);
    let request = data_cloud_access_token_request(&core);
    let response = match cancellation.run(host.fetch(request.clone(), &cancellation)).await {
        None => return Err(cancel()),
        Some(Err(error)) => return Err(fail(SalesforceError::new(error.message()), None)),
        Some(Ok(response)) => response,
    };
    let data_cloud =
        read_data_cloud_access_token_response(&request, &response, host.now()).map_err(|error| fail(error, None))?;
    reached(ConnectionStatus::DataCloudTokenReceived);
    Ok(SalesforceAuthentication { tokens: SalesforceTokens { core, data_cloud }, user_info })
}

/// Set up a Salesforce or Database.com connection with its params: the login and the Hyper channel with its tokens. The
/// connection takes the channel once it is ready.
pub async fn setup_salesforce<H: SetupHost>(
    host: Rc<H>,
    connector: ConnectorType,
    params: JsonObject,
    config: SalesforceOAuthConfig,
    force_relogin: bool,
    cancellation: CancellationToken,
) -> Result<(), SetupFailure> {
    let sf_params = SalesforceConnectionParams::from_object(&params);
    let login = authenticate_salesforce(host.clone(), params, config, force_relogin, cancellation).await?;
    ready_channel(&*host, SharedSalesforceChannel::new(connector, &sf_params, login.tokens))
}

/// Hand the channel to the connection, a login whose tokens name no server fails the setup
fn ready_channel<H: SetupHost>(host: &H, channel: Result<SharedSalesforceChannel, String>) -> Result<(), SetupFailure> {
    match channel {
        Ok(channel) => {
            host.report(SetupEvent::Reached(ConnectionStatus::ChannelSetupStarted));
            host.report(SetupEvent::ChannelReady(ConnectionChannel::Salesforce(channel)));
            Ok(())
        }
        Err(message) => {
            host.report(failed(&message));
            host.log(
                LogLevel::Warn,
                "Failed to open the Salesforce channel",
                &[("target", LOG_TARGET), ("error", &message)],
            );
            Err(SetupFailure::failed(message))
        }
    }
}

/// The login failed
fn failed(message: &str) -> SetupEvent {
    SetupEvent::Ended { status: ConnectionStatus::AuthFailed, error: Some(DetailedError::new(message)) }
}

/// The login was cancelled
fn cancelled() -> SetupEvent {
    SetupEvent::Ended { status: ConnectionStatus::AuthCancelled, error: Some(DetailedError::new(CANCELLED_MESSAGE)) }
}

/// Set up a Salesforce or Database.com connection with the credentials of a login that another connection of its
/// authentication holds (docs/design/connection_authentication.md): no OAuth flow, the tokens are refreshed if they
/// expire soon and the connection takes a channel of its own with them. A failed refresh fails the setup, the login has
/// to run again.
pub async fn setup_salesforce_with_credentials<H: SetupHost>(
    host: Rc<H>,
    connector: ConnectorType,
    params: JsonObject,
    credentials: SalesforceCredentials,
    cancellation: CancellationToken,
) -> Result<(), SetupFailure> {
    host.report(SetupEvent::Started { status: ConnectionStatus::AuthStarted, params: params.clone() });
    match cancellation.run(credentials.fresh(&host)).await {
        None => {
            host.report(cancelled());
            return Err(SetupFailure::cancelled());
        }
        Some(Err(message)) => {
            host.report(failed(&message));
            host.log(
                LogLevel::Warn,
                "Failed to reuse the Salesforce login",
                &[("target", LOG_TARGET), ("error", &message)],
            );
            return Err(SetupFailure::failed(message));
        }
        Some(Ok(())) => {}
    }
    let sf_params = SalesforceConnectionParams::from_object(&params);
    ready_channel(&*host, SharedSalesforceChannel::with_credentials(connector, &sf_params, credentials))
}

/// The parameters of the authorization request and its state for the log: the state, the challenge and the login hint
/// are redacted
fn logged_authorization(
    params: &SalesforceConnectionParams,
    config: &SalesforceOAuthConfig,
    state: &OAuthState,
    force_relogin: bool,
) -> (String, String) {
    let redacted = "<redacted>";
    let mut parameters = serde_json::Map::new();
    parameters.insert("client_id".into(), params.app_consumer_key.clone().into());
    parameters.insert("redirect_uri".into(), config.oauth_redirect.clone().into());
    parameters.insert("code_challenge".into(), redacted.into());
    parameters.insert("code_challenge_method".into(), "S256".into());
    parameters.insert("response_type".into(), "code".into());
    parameters.insert("state".into(), redacted.into());
    if force_relogin {
        parameters.insert("prompt".into(), "login".into());
    }
    if !params.login.is_empty() {
        parameters.insert("login_hint".into(), redacted.into());
    }
    let provider = state.salesforce_provider.as_ref();
    let logged_state = serde_json::json!({
        "flowId": redacted,
        "flowVariant": state.flow_variant,
        "debugMode": state.debug_mode,
        "callbackUrl": state.callback_url,
        "salesforceProvider": {
            "instanceUrl": provider.map(|p| p.instance_url.clone()),
            "appConsumerKey": provider.map(|p| p.app_consumer_key.clone()),
            "requestedAt": provider.map(|p| p.requested_at),
            "expiresAt": provider.map(|p| p.expires_at),
        },
    });
    (serde_json::Value::Object(parameters).to_string(), logged_state.to_string())
}
