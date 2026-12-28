//! The setup of a Trino connection: an optional OAuth flow and the channel.

use super::details::{replace_channel, ConnectionChannel, ConnectionDetails, DetailedError};
use super::params::JsonObject;
use super::{ConnectionHealth, ConnectionState, ConnectionStatus};
use crate::handles::HandleEffect;
use crate::trino::SharedTrinoChannel;

/// An action of the setup of a Trino connection
#[derive(Debug, Clone, PartialEq)]
pub enum TrinoAction {
    /// The OAuth flow started with the params of the connector
    OAuthStarted { params: JsonObject },
    /// The OAuth flow was cancelled. The error is not kept.
    OAuthCancelled(DetailedError),
    /// The OAuth flow failed
    OAuthFailed(DetailedError),
    /// The PKCE challenge is being generated
    GeneratingPkceChallenge,
    /// The PKCE challenge was generated, the setup keeps it
    GeneratedPkceChallenge,
    /// The browser opened the login
    OAuthBrowserOpened,
    /// The code of the login arrived, the setup exchanges it
    ReceivedOAuthCode,
    /// The access token was requested
    RequestingAccessToken,
    /// The access token arrived, the channel gets it
    ReceivedAccessToken,
    /// The channel setup started with the params of the connector
    ChannelSetupStarted { params: JsonObject },
    /// The channel setup was cancelled. The error is not kept.
    ChannelSetupCancelled(DetailedError),
    /// The channel setup failed
    ChannelSetupFailed(DetailedError),
    /// The channel is ready, the connection waits for the health check. The connection owns the channel with its
    /// access token from now on.
    ChannelReady(SharedTrinoChannel),
}

impl TrinoAction {
    /// The status and health of a connection after the action
    fn status(&self) -> (ConnectionStatus, ConnectionHealth) {
        use ConnectionHealth::*;
        match self {
            TrinoAction::OAuthStarted { .. } => (ConnectionStatus::AuthStarted, Connecting),
            TrinoAction::OAuthCancelled(_) => (ConnectionStatus::AuthCancelled, Cancelled),
            TrinoAction::OAuthFailed(_) => (ConnectionStatus::AuthFailed, Failed),
            TrinoAction::GeneratingPkceChallenge => (ConnectionStatus::PkceGenerationStarted, Connecting),
            TrinoAction::GeneratedPkceChallenge => (ConnectionStatus::PkceGenerated, Connecting),
            TrinoAction::OAuthBrowserOpened => (ConnectionStatus::WaitingForOAuthCodeViaLink, Connecting),
            TrinoAction::ReceivedOAuthCode => (ConnectionStatus::OAuthCodeReceived, Connecting),
            TrinoAction::RequestingAccessToken => (ConnectionStatus::AccessTokenRequested, Connecting),
            TrinoAction::ReceivedAccessToken => (ConnectionStatus::AccessTokenReceived, Connecting),
            TrinoAction::ChannelSetupStarted { .. } => (ConnectionStatus::ChannelSetupStarted, Connecting),
            TrinoAction::ChannelSetupCancelled(_) => (ConnectionStatus::ChannelSetupCancelled, Cancelled),
            TrinoAction::ChannelSetupFailed(_) => (ConnectionStatus::ChannelSetupFailed, Failed),
            TrinoAction::ChannelReady(_) => (ConnectionStatus::ChannelReady, Connecting),
        }
    }
}

/// Apply an action of the setup to a Trino connection. The caller checked that the connection is one of Trino.
pub(super) fn reduce(state: &mut ConnectionState, action: TrinoAction, effects: &mut Vec<HandleEffect>) {
    let ConnectionDetails { setup_params, error: setup_error, channel, .. } = &mut state.details;
    (state.status, state.health) = action.status();
    match action {
        TrinoAction::OAuthStarted { params } | TrinoAction::ChannelSetupStarted { params } => {
            *setup_params = Some(params);
            *setup_error = None;
            replace_channel(channel, None, effects);
        }
        TrinoAction::OAuthCancelled(_) | TrinoAction::ChannelSetupCancelled(_) => {
            replace_channel(channel, None, effects)
        }
        TrinoAction::OAuthFailed(error) | TrinoAction::ChannelSetupFailed(error) => {
            *setup_error = Some(error);
            replace_channel(channel, None, effects);
        }
        TrinoAction::GeneratingPkceChallenge
        | TrinoAction::GeneratedPkceChallenge
        | TrinoAction::OAuthBrowserOpened
        | TrinoAction::ReceivedOAuthCode
        | TrinoAction::RequestingAccessToken
        | TrinoAction::ReceivedAccessToken => {}
        TrinoAction::ChannelReady(shared) => {
            replace_channel(channel, Some(ConnectionChannel::Trino(shared)), effects);
        }
    }
}
