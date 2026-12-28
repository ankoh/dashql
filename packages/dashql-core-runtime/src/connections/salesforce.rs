//! The setup of a Salesforce Data Cloud or Database.com connection: the OAuth flow of the core login, the Data Cloud
//! token and the channel.

use serde_json::Value;

use super::details::{replace_channel, ConnectionChannel, ConnectionDetails, ConnectorDetails, DetailedError};
use super::params::{string_field, JsonObject};
use super::{ConnectionHealth, ConnectionState, ConnectionStatus};
use crate::handles::HandleEffect;
use crate::salesforce::SharedSalesforceChannel;

/// An action of the setup of a Salesforce connection
#[derive(Debug, Clone, PartialEq)]
pub enum SalesforceAction {
    /// The setup started with the params of the connector. The steps of an earlier OAuth flow stay.
    SetupStarted { params: JsonObject },
    /// The setup was cancelled
    SetupCancelled(DetailedError),
    /// The setup failed
    SetupFailed(DetailedError),
    /// The PKCE challenge is being generated
    GeneratingPkceChallenge,
    /// The PKCE challenge was generated, the setup keeps it
    GeneratedPkceChallenge,
    /// The native app opened the login link
    OAuthNativeLinkOpened,
    /// The web app opened the login window
    OAuthWebWindowOpened,
    /// The login window was closed
    OAuthWebWindowClosed,
    /// The code of the core login arrived, the setup exchanges it
    ReceivedCoreAuthCode,
    /// The core access token was requested
    RequestingCoreAuthToken,
    /// The core access token arrived, the setup keeps it until the channel takes it
    ReceivedCoreAuthToken,
    /// The user info of the core login arrived, the username or the email becomes the login of the setup params
    ReceivedCoreUserInfo { preferred_username: Option<String>, email: Option<String> },
    /// The Data Cloud access token was requested
    RequestingDataCloudAccessToken,
    /// The Data Cloud access token arrived, the setup keeps it until the channel takes it
    ReceivedDataCloudAccessToken,
    /// The channel setup started
    ChannelSetupStarted,
    /// The channel setup was cancelled
    ChannelSetupCancelled(DetailedError),
    /// The channel setup failed
    ChannelSetupFailed(DetailedError),
    /// The channel is ready with the tokens of the login, the connection waits for the health check. The connection owns
    /// the channel with the tokens from now on.
    ChannelReady(SharedSalesforceChannel),
}

impl SalesforceAction {
    /// The status and health of a connection after the action, none if the action keeps them
    fn status(&self) -> Option<(ConnectionStatus, ConnectionHealth)> {
        use ConnectionHealth::*;
        Some(match self {
            SalesforceAction::SetupStarted { .. } => (ConnectionStatus::AuthStarted, Connecting),
            SalesforceAction::SetupCancelled(_) => (ConnectionStatus::AuthCancelled, Cancelled),
            SalesforceAction::SetupFailed(_) => (ConnectionStatus::AuthFailed, Failed),
            SalesforceAction::GeneratingPkceChallenge => (ConnectionStatus::PkceGenerationStarted, Connecting),
            SalesforceAction::GeneratedPkceChallenge => (ConnectionStatus::PkceGenerated, Connecting),
            SalesforceAction::OAuthNativeLinkOpened => (ConnectionStatus::WaitingForOAuthCodeViaLink, Connecting),
            SalesforceAction::OAuthWebWindowOpened => (ConnectionStatus::WaitingForOAuthCodeViaWindow, Connecting),
            SalesforceAction::ReceivedCoreAuthCode => (ConnectionStatus::OAuthCodeReceived, Connecting),
            SalesforceAction::RequestingCoreAuthToken => (ConnectionStatus::AccessTokenRequested, Connecting),
            SalesforceAction::ReceivedCoreAuthToken => (ConnectionStatus::CoreAccessTokenReceived, Connecting),
            SalesforceAction::RequestingDataCloudAccessToken => (ConnectionStatus::DataCloudTokenRequested, Connecting),
            SalesforceAction::ReceivedDataCloudAccessToken => (ConnectionStatus::DataCloudTokenReceived, Connecting),
            SalesforceAction::ChannelSetupStarted => (ConnectionStatus::ChannelSetupStarted, Connecting),
            SalesforceAction::ChannelSetupCancelled(_) => (ConnectionStatus::ChannelSetupCancelled, Cancelled),
            SalesforceAction::ChannelSetupFailed(_) => (ConnectionStatus::ChannelSetupFailed, Failed),
            SalesforceAction::ChannelReady(_) => (ConnectionStatus::ChannelReady, Connecting),
            SalesforceAction::OAuthWebWindowClosed | SalesforceAction::ReceivedCoreUserInfo { .. } => return None,
        })
    }
}

/// Apply an action of the setup to a Salesforce connection. The caller checked that the connection is one of
/// Salesforce or Database.com.
pub(super) fn reduce(state: &mut ConnectionState, action: SalesforceAction, effects: &mut Vec<HandleEffect>) {
    let ConnectionDetails { setup_params, channel_error, health_check_error, channel, connector } = &mut state.details;
    let (ConnectorDetails::SalesforceDataCloud(salesforce) | ConnectorDetails::Dbcom(salesforce)) = connector else {
        return;
    };
    if let Some((status, health)) = action.status() {
        state.status = status;
        state.health = health;
    }
    match action {
        SalesforceAction::SetupStarted { params } => {
            *setup_params = Some(params);
            salesforce.setup_error = None;
            *channel_error = None;
            *health_check_error = None;
            salesforce.oauth_state.get_or_insert_with(Default::default);
            replace_channel(channel, None, effects);
        }
        SalesforceAction::SetupCancelled(error) | SalesforceAction::SetupFailed(error) => {
            salesforce.setup_error = Some(error);
            replace_channel(channel, None, effects);
        }
        SalesforceAction::GeneratingPkceChallenge | SalesforceAction::ChannelSetupStarted => {
            replace_channel(channel, None, effects)
        }
        SalesforceAction::GeneratedPkceChallenge => {
            salesforce.oauth_state.get_or_insert_with(Default::default).pkce_generated = true;
        }
        SalesforceAction::OAuthNativeLinkOpened
        | SalesforceAction::OAuthWebWindowOpened
        | SalesforceAction::OAuthWebWindowClosed
        | SalesforceAction::ReceivedCoreAuthCode
        | SalesforceAction::RequestingCoreAuthToken
        | SalesforceAction::ReceivedCoreAuthToken
        | SalesforceAction::RequestingDataCloudAccessToken
        | SalesforceAction::ReceivedDataCloudAccessToken => {}
        SalesforceAction::ReceivedCoreUserInfo { preferred_username, email } => {
            // The account becomes the login hint of the next connects and of shared links and files
            let account = preferred_username.or(email).filter(|account| !account.is_empty());
            if let Some(params) = setup_params {
                let login = account.or_else(|| string_field(params, "login").map(str::to_string)).unwrap_or_default();
                params.insert("login".to_string(), Value::String(login));
            }
        }
        SalesforceAction::ChannelSetupCancelled(error) | SalesforceAction::ChannelSetupFailed(error) => {
            *channel_error = Some(error);
            replace_channel(channel, None, effects);
        }
        SalesforceAction::ChannelReady(ready) => {
            replace_channel(channel, Some(ConnectionChannel::Salesforce(ready)), effects);
        }
    }
}
