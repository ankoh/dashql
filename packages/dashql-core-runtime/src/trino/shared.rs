//! The Trino channel of a connection, shared by every query that runs on the connection.
//!
//! The connection owns the channel from the moment its setup made it ready (`SetupEvent::ChannelReady`): the endpoint,
//! the auth with the OAuth access token and the default catalog and schema. The endpoint, the auth and the token are the
//! credentials of the login, which the connections of one authentication share
//! (docs/design/connection_authentication.md). The queries of the connection (the ones of
//! the user, the metadata queries of the catalog loader, the probes of the health checks, the statements of the runs of
//! workbooks) borrow it. An access token about to expire is refreshed once for all of them: the first query that needs
//! a fresh token starts the refresh, the others wait for its outcome. The refresh runs to its end even if the query
//! that started it is cancelled, so a rotating refresh token is never sent twice.

use std::cell::RefCell;
use std::fmt;
use std::rc::Rc;

use super::error::TrinoResult;
use super::protocol::{TrinoAccessToken, TrinoChannel, TrinoRequest};
use crate::connections::TrinoSessionDefaults;
use crate::host::single_flight::SingleFlight;
use crate::host::{timeout, LogLevel};
use crate::http::{CancellationToken, FetchOutcome, HttpHost, HttpRequest};
use crate::time::Millis;

/// How long a refresh of the access token may take, a refresh that takes longer fails
pub const TOKEN_REFRESH_TIMEOUT_MS: f64 = 30.0 * 1000.0;

/// The credentials of a Trino login: the endpoint, the auth and the OAuth access token with its refresh. The channels
/// of the connections of one authentication hold the same credentials (docs/design/connection_authentication.md), a
/// refresh runs once for all of them, so a rotating refresh token is never sent twice. Clones refer to the same
/// credentials.
#[derive(Clone)]
pub struct TrinoCredentials {
    /// The channel of the login, its defaults are the ones of the connection that logged in
    channel: Rc<RefCell<TrinoChannel>>,
    /// The refresh of the access token
    refresh: SingleFlight<TrinoResult<()>>,
}

impl TrinoCredentials {
    /// The access token, none for basic auth
    pub fn access_token(&self) -> Option<TrinoAccessToken> {
        self.channel.borrow().access_token.clone()
    }

    /// Do two values refer to the same credentials?
    pub fn same(&self, other: &TrinoCredentials) -> bool {
        Rc::ptr_eq(&self.channel, &other.channel)
    }
}

/// A Trino channel that the queries of a connection share: the credentials of its login and the catalog and schema of
/// the connection. Clones refer to the same channel.
#[derive(Clone)]
pub struct SharedTrinoChannel {
    credentials: TrinoCredentials,
    /// The catalog and schema of the names that statements leave out
    defaults: TrinoSessionDefaults,
}

impl SharedTrinoChannel {
    /// Share a channel, with credentials of its own
    pub fn new(channel: TrinoChannel) -> Self {
        let defaults = channel.defaults.clone();
        let credentials =
            TrinoCredentials { channel: Rc::new(RefCell::new(channel)), refresh: SingleFlight::default() };
        Self { credentials, defaults }
    }

    /// The channel of a connection with the credentials of a login and the catalog and schema of the connection
    pub fn with_credentials(credentials: TrinoCredentials, defaults: TrinoSessionDefaults) -> Self {
        Self { credentials, defaults }
    }

    /// The credentials of the login
    pub fn credentials(&self) -> &TrinoCredentials {
        &self.credentials
    }

    /// The channel as it is now, e.g. with the current access token, with the defaults of the connection
    pub fn channel(&self) -> TrinoChannel {
        let mut channel = self.credentials.channel.borrow().clone();
        channel.defaults = self.defaults.clone();
        channel
    }

    /// The access token of the channel, none for basic auth
    pub fn access_token(&self) -> Option<TrinoAccessToken> {
        self.credentials.access_token()
    }

    /// The HTTP request of a request of the protocol with the current auth headers
    pub fn http_request(&self, request: &TrinoRequest) -> TrinoResult<HttpRequest> {
        self.channel().http_request(request)
    }

    /// Make sure that the access token is fresh before a request. A token about to expire is refreshed once, every
    /// caller waits for the one refresh. It runs in a task of its own to its end or times out, so a caller that stops
    /// waiting never drops a refresh that others wait for. A failed refresh keeps the old token and is logged, the
    /// callers fail with its error. `on_end` hears how the refresh that this caller started ended.
    pub async fn fresh<H: HttpHost>(
        &self,
        host: &Rc<H>,
        on_end: impl FnOnce(&TrinoResult<()>) + 'static,
    ) -> TrinoResult<()> {
        let TrinoCredentials { channel, refresh } = &self.credentials;
        if let Some(running) = refresh.running() {
            return running.await;
        }
        let now = host.now() as Millis;
        let Some(request) = channel.borrow().token_refresh_request(now) else { return Ok(()) };
        let (task_host, channel) = (host.clone(), channel.clone());
        let task = async move {
            let response = task_host.fetch(request, &CancellationToken::new());
            let outcome = match timeout(&*task_host, TOKEN_REFRESH_TIMEOUT_MS, response).await {
                Some(response) => FetchOutcome::from(response),
                None => FetchOutcome::NetworkError("The refresh of the access token timed out".to_string()),
            };
            let now = task_host.now() as Millis;
            let refreshed = channel.borrow_mut().finish_token_refresh(&outcome, now);
            if let Err(error) = &refreshed {
                let details = [("error", error.message.as_str()), ("target", "trino_channel")];
                task_host.log(LogLevel::Warn, "Failed to refresh the access token", &details);
            }
            on_end(&refreshed);
            refreshed
        };
        refresh.start(&**host, task).await
    }
}

/// Two values are equal if they refer to the same channel: the same credentials and the same defaults
impl PartialEq for SharedTrinoChannel {
    fn eq(&self, other: &Self) -> bool {
        self.credentials.same(&other.credentials) && self.defaults == other.defaults
    }
}

impl Eq for SharedTrinoChannel {}

/// Names the endpoint only, never the credentials
impl fmt::Debug for SharedTrinoChannel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let endpoint =
            self.credentials.channel.try_borrow().map(|channel| channel.endpoint.clone()).unwrap_or_default();
        f.debug_struct("SharedTrinoChannel").field("endpoint", &endpoint).finish()
    }
}
