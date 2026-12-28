//! The setup of a connection as the connection sees it: how far it got, and what a setup reports to its connection.
//!
//! The setups of the connectors (`crate::connection_setup`) report the same events. The health of a connection follows
//! from the last step of its setup.

use std::fmt;

use super::details::{replace_channel, ConnectionChannel, DetailedError};
use super::label::is_hyper_wasm_connection;
use super::params::{ConnectionParams, JsonObject};
use super::{CatalogRefreshRequest, ConnectionState, ConnectionStateChange};

/// How far the setup of a connection got
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionStatus {
    NotStarted,

    // The health check
    HealthCheckStarted,
    HealthCheckFailed,
    HealthCheckCancelled,
    HealthCheckSucceeded,

    // The channel setup
    ChannelSetupStarted,
    ChannelSetupFailed,
    ChannelSetupCancelled,
    ChannelReady,

    // OAuth
    AuthStarted,
    AuthCancelled,
    AuthFailed,
    PkceGenerationStarted,
    PkceGenerated,
    WaitingForOAuthCodeViaWindow,
    WaitingForOAuthCodeViaLink,
    OAuthCodeReceived,
    AccessTokenRequested,
    AccessTokenReceived,

    // The OAuth of Salesforce
    DataCloudTokenRequested,
    DataCloudTokenReceived,
    CoreAccessTokenReceived,
}

impl ConnectionStatus {
    /// The health of a connection whose setup got this far. The embedded Hyper is online once its channel is ready
    /// (`ConnectionState::health`).
    fn health(self) -> ConnectionHealth {
        match self {
            ConnectionStatus::NotStarted => ConnectionHealth::NotStarted,
            ConnectionStatus::HealthCheckSucceeded => ConnectionHealth::Online,
            ConnectionStatus::HealthCheckFailed
            | ConnectionStatus::ChannelSetupFailed
            | ConnectionStatus::AuthFailed => ConnectionHealth::Failed,
            ConnectionStatus::HealthCheckCancelled
            | ConnectionStatus::ChannelSetupCancelled
            | ConnectionStatus::AuthCancelled => ConnectionHealth::Cancelled,
            _ => ConnectionHealth::Connecting,
        }
    }
}

/// The health of a connection
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionHealth {
    NotStarted,
    Connecting,
    Cancelled,
    Online,
    Failed,
}

impl ConnectionHealth {
    /// Is a connection connected or connecting? An open connection keeps its protocol and can't be merged.
    pub fn is_open(self) -> bool {
        matches!(self, ConnectionHealth::Connecting | ConnectionHealth::Online)
    }
}

impl fmt::Display for ConnectionHealth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            ConnectionHealth::NotStarted => "Not Started",
            ConnectionHealth::Connecting => "Connecting",
            ConnectionHealth::Cancelled => "Cancelled",
            ConnectionHealth::Online => "Online",
            ConnectionHealth::Failed => "Failed",
        })
    }
}

/// What a setup reports. The PKCE verifier, the codes and the tokens stay with the setup, only the ready channel
/// brings the tokens.
#[derive(Debug, Clone, PartialEq)]
pub enum SetupEvent {
    /// The setup started with the params of the connector, with a login (`AuthStarted`) or with the channel
    /// (`ChannelSetupStarted`)
    Started { status: ConnectionStatus, params: JsonObject },
    /// The setup got further
    Reached(ConnectionStatus),
    /// A login of Salesforce resolved its account. It becomes the login hint of the next connects and of shared links
    /// and files.
    LoggedInAs(String),
    /// The channel is ready, the connection owns it from now on
    ChannelReady(ConnectionChannel),
    /// The setup failed or was cancelled, with the error that the connection shows
    Ended { status: ConnectionStatus, error: Option<DetailedError> },
}

impl SetupEvent {
    /// How far the setup got with the event, none if it got no further
    pub fn status(&self) -> Option<ConnectionStatus> {
        match self {
            SetupEvent::Started { status, .. } | SetupEvent::Reached(status) | SetupEvent::Ended { status, .. } => {
                Some(*status)
            }
            SetupEvent::ChannelReady(_) => Some(ConnectionStatus::ChannelReady),
            SetupEvent::LoggedInAs(_) => None,
        }
    }
}

impl ConnectionState {
    /// The health, it follows from the status. The embedded Hyper is online with its channel, a server answers a
    /// health check first.
    pub fn health(&self) -> ConnectionHealth {
        if self.status == ConnectionStatus::ChannelReady && is_hyper_wasm_connection(self) {
            return ConnectionHealth::Online;
        }
        self.status.health()
    }

    /// The catalog of a connection that comes online is loaded if it never was, and always if its database doesn't
    /// outlive the app
    fn request_catalog(&mut self) {
        if !self.params.connector.connector().catalog_is_durable(&self.params.params) {
            self.catalog_updates.request(CatalogRefreshRequest::Forced);
        } else if !self.catalog_updates.loaded_once {
            self.catalog_updates.request(CatalogRefreshRequest::Missing);
        }
    }

    /// Apply an event of the setup. A setup that brings the connection online makes its params the params of the
    /// connection.
    pub(super) fn apply_setup(&mut self, event: SetupEvent, change: &mut ConnectionStateChange) {
        let was_online = self.health() == ConnectionHealth::Online;
        if let Some(status) = event.status() {
            self.status = status;
        }
        let details = &mut self.details;
        match event {
            SetupEvent::Started { params, .. } => {
                // The draft goes once the connection is online, if the setup used it
                let used = |draft: &&ConnectionParams| {
                    draft.without_draft_rows()
                        == ConnectionParams::new(details.connector, params.clone()).without_draft_rows()
                };
                self.setup_draft = self.params_draft.as_ref().filter(used).cloned();
                details.setup_params = Some(params);
                details.error = None;
                replace_channel(&mut details.channel, None, &mut change.effects);
            }
            SetupEvent::Reached(_) => {}
            SetupEvent::LoggedInAs(account) => {
                if let Some(params) = &mut details.setup_params {
                    params.insert("login".to_string(), account.into());
                }
            }
            SetupEvent::ChannelReady(channel) => {
                replace_channel(&mut details.channel, Some(channel), &mut change.effects);
            }
            SetupEvent::Ended { status, error } => {
                details.error = error;
                // The channel of a failed health check stays until the next setup
                if !matches!(status, ConnectionStatus::HealthCheckFailed | ConnectionStatus::HealthCheckCancelled) {
                    replace_channel(&mut details.channel, None, &mut change.effects);
                }
            }
        }
        if self.health() == ConnectionHealth::Online {
            if let Some(params) = self.details.connection_params() {
                self.params = params.without_draft_rows();
            }
            // A draft that changed during the setup stays
            let draft = self.setup_draft.take();
            if draft.is_some() && self.params_draft == draft {
                self.params_draft = None;
            }
            // A connection becomes active the first time it is online
            self.active = true;
            if !was_online {
                self.request_catalog();
                self.supersede_update(change);
            }
        }
        change.changed = true;
    }
}
