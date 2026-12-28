//! What an OAuth flow asks of the platform.
//!
//! The connectors build the authorization URL and exchange the code for a token over `HttpHost::fetch`. The platform
//! generates the PKCE challenge and the random state (the core has no SHA-256 and no randomness of its own), opens the
//! authorization page and hands back the callback: a loopback server for Trino, the redirect page of the app for
//! Salesforce, in the browser as a window and in the desktop app as a link. A flow stops when its token is cancelled.
//! The steps that both flows share are functions here.

use std::cell::Cell;
use std::future::Future;
use std::rc::Rc;

use super::SetupHost;
use crate::connections::{ConnectionStatus, OAuthPkceChallenge, SetupEvent};
use crate::host::HostError;
use crate::http::{CancellationToken, HttpHost};
use crate::salesforce::{OAuthFlowEvent, OAuthFlowInfo, OAuthRedirectData};

/// What the loopback redirect of an OAuth flow received
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct OAuthCallback {
    /// The authorization code
    pub code: Option<String>,
    /// The state of the authorization request
    pub state: Option<String>,
    /// The error of the identity provider
    pub error: Option<String>,
    /// The description of the error
    pub error_description: Option<String>,
}

/// Learns what the platform shows while the user authorizes
pub type OAuthEvents = Rc<dyn Fn(OAuthFlowEvent)>;

/// The OAuth flows of the platform
pub trait OAuthHost: HttpHost {
    /// A PKCE challenge: a random verifier and the base64url of its SHA-256 digest
    fn generate_pkce(&self) -> impl Future<Output = Result<OAuthPkceChallenge, HostError>> + 'static;
    /// A random id, e.g. the state of an authorization request. A flow never runs without one: an empty id would bind
    /// the callback to nothing.
    fn random_id(&self) -> Result<String, HostError>;
    /// How the platform takes the user through the redirect page, it goes into the state of a flow
    fn flow_info(&self) -> OAuthFlowInfo;
    /// Receive the redirect on a loopback server at the callback URL, open the authorization URL and wait for the
    /// callback. Fails if the platform has no loopback server.
    fn authorize_with_loopback(
        &self,
        url: &str,
        callback_url: &str,
        events: OAuthEvents,
        cancellation: &CancellationToken,
    ) -> impl Future<Output = Result<OAuthCallback, HostError>> + 'static;
    /// Open the authorization URL and wait until the redirect page hands over the callback whose state has the flow id
    fn authorize_with_redirect_page(
        &self,
        url: &str,
        flow_id: &str,
        events: OAuthEvents,
        cancellation: &CancellationToken,
    ) -> impl Future<Output = Result<OAuthRedirectData, HostError>> + 'static;
}

/// The PKCE challenge of a flow and the random id that binds its callback to it, a flow without one fails
pub(super) async fn begin_flow<H: OAuthHost>(host: &H) -> Result<(OAuthPkceChallenge, String), HostError> {
    let pkce = host.generate_pkce().await?;
    let id = host.random_id()?;
    if id.is_empty() {
        return Err(HostError::new("The platform generated no random id for the OAuth flow"));
    }
    Ok((pkce, id))
}

/// Wait for the callback of an authorization, none if the setup is cancelled first. The connection hears which page
/// opened while the flow waits, not after it.
pub(super) async fn wait_for_callback<H: SetupHost, T, F: Future<Output = Result<T, HostError>>>(
    host: &Rc<H>,
    cancellation: &CancellationToken,
    authorize: impl FnOnce(OAuthEvents) -> F,
) -> Option<Result<T, HostError>> {
    let waiting = Rc::new(Cell::new(true));
    let events: OAuthEvents = {
        let (host, waiting) = (host.clone(), waiting.clone());
        Rc::new(move |event| {
            let status = match event {
                _ if !waiting.get() => return,
                OAuthFlowEvent::ExternalBrowserOpened => ConnectionStatus::WaitingForOAuthCodeViaLink,
                OAuthFlowEvent::WindowOpened => ConnectionStatus::WaitingForOAuthCodeViaWindow,
                OAuthFlowEvent::WindowClosed => return,
            };
            host.report(SetupEvent::Reached(status));
        })
    };
    let callback = cancellation.run(authorize(events)).await;
    waiting.set(false);
    callback
}

/// The error of the identity provider in a callback, its description if it has one
pub(super) fn callback_error(error: Option<String>, description: Option<String>) -> Option<String> {
    let present = |text: &String| !text.is_empty();
    let error = error.filter(present)?;
    Some(description.filter(present).unwrap_or(error))
}
