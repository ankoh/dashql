//! The Trino channel of a connection, shared by every query that runs on the connection.
//!
//! The connection owns the channel from the moment its setup made it ready (`TrinoAction::ChannelReady`): the endpoint,
//! the auth with the OAuth access token and the default catalog and schema. The endpoint, the auth and the token are the
//! credentials of the login, which the connections of one authentication share
//! (docs/wip/connection_authentication.md). The queries of the connection (the ones of
//! the user, the metadata queries of the catalog loader, the probes of the health checks, the statements of the runs of
//! workbooks) borrow it. An access token about to expire is refreshed once for all of them: the first query that needs
//! a fresh token starts the refresh, the others wait for its outcome. The refresh runs to its end even if the query
//! that started it is cancelled, so a rotating refresh token is never sent twice.

use std::cell::RefCell;
use std::fmt;
use std::rc::Rc;

use super::error::{TrinoError, TrinoErrorKind, TrinoResult};
use super::protocol::{TokenRefresh, TrinoAccessToken, TrinoChannel, TrinoRequest};
use crate::connections::TrinoSessionDefaults;
use crate::host::signal::{oneshot, Receiver, Sender};
use crate::http::{FetchOutcome, HttpRequest};
use crate::time::Millis;

/// How a request may proceed with the access token of a shared channel
pub enum TokenCheck {
    /// The token is fresh, or the channel doesn't refresh tokens
    Fresh,
    /// The caller starts the refresh: it sends the request and passes the outcome to `finish_token_refresh`, all
    /// callers wait for the receiver
    Started { request: HttpRequest, refreshed: Receiver<TrinoResult<()>> },
    /// A refresh runs already, wait for its outcome
    Pending(Receiver<TrinoResult<()>>),
}

struct SharedState {
    /// The channel of the login, its defaults are the ones of the connection that logged in
    channel: TrinoChannel,
    /// The callers that wait for the refresh that runs
    waiters: Vec<Sender<TrinoResult<()>>>,
}

/// The credentials of a Trino login: the endpoint, the auth and the OAuth access token with its refresh. The channels
/// of the connections of one authentication hold the same credentials (docs/wip/connection_authentication.md), a
/// refresh runs once for all of them, so a rotating refresh token is never sent twice. Clones refer to the same
/// credentials.
#[derive(Clone)]
pub struct TrinoCredentials {
    state: Rc<RefCell<SharedState>>,
}

impl TrinoCredentials {
    /// The access token, none for basic auth
    pub fn access_token(&self) -> Option<TrinoAccessToken> {
        self.state.borrow().channel.access_token.clone()
    }

    /// Do two values refer to the same credentials?
    pub fn same(&self, other: &TrinoCredentials) -> bool {
        Rc::ptr_eq(&self.state, &other.state)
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
            TrinoCredentials { state: Rc::new(RefCell::new(SharedState { channel, waiters: Vec::new() })) };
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
        let mut channel = self.credentials.state.borrow().channel.clone();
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

    /// Check the access token before a request at a time. A token about to expire is refreshed once, the first caller
    /// starts the refresh and every caller waits for it.
    pub fn check_token(&self, now: Millis) -> TokenCheck {
        let mut state = self.credentials.state.borrow_mut();
        match state.channel.begin_token_refresh(now) {
            TokenRefresh::NotNeeded => TokenCheck::Fresh,
            TokenRefresh::Started(request) => {
                let (sender, refreshed) = oneshot();
                state.waiters.push(sender);
                TokenCheck::Started { request, refreshed }
            }
            TokenRefresh::Pending => {
                let (sender, refreshed) = oneshot();
                state.waiters.push(sender);
                TokenCheck::Pending(refreshed)
            }
        }
    }

    /// Apply the outcome of the refresh that a caller started and tell everyone who waits for it. Returns the new
    /// token. A failed refresh keeps the old token, the waiting requests fail with the error.
    pub fn finish_token_refresh(&self, outcome: &FetchOutcome, now: Millis) -> TrinoResult<TrinoAccessToken> {
        let (result, waiters) = {
            let mut state = self.credentials.state.borrow_mut();
            let result = state.channel.finish_token_refresh(outcome, now).and_then(|()| {
                state
                    .channel
                    .access_token
                    .clone()
                    .ok_or_else(|| TrinoError::protocol("The refresh left no access token"))
            });
            (result, std::mem::take(&mut state.waiters))
        };
        for waiter in waiters {
            waiter.send(result.clone().map(|_| ()));
        }
        result
    }

    /// Do two values refer to the same channel: the same credentials and the same defaults?
    pub fn same(&self, other: &SharedTrinoChannel) -> bool {
        self.credentials.same(&other.credentials) && self.defaults == other.defaults
    }
}

/// The outcome of waiting for a refresh, a refresh whose sender went away failed
pub fn refresh_outcome(received: Option<TrinoResult<()>>) -> TrinoResult<()> {
    received.unwrap_or_else(|| {
        Err(TrinoError::new(TrinoErrorKind::OAuth, "The refresh of the access token ended without an outcome"))
    })
}

impl PartialEq for SharedTrinoChannel {
    fn eq(&self, other: &Self) -> bool {
        self.same(other)
    }
}

impl Eq for SharedTrinoChannel {}

/// Names the endpoint only, never the credentials
impl fmt::Debug for SharedTrinoChannel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let endpoint =
            self.credentials.state.try_borrow().map(|state| state.channel.endpoint.clone()).unwrap_or_default();
        f.debug_struct("SharedTrinoChannel").field("endpoint", &endpoint).finish()
    }
}
