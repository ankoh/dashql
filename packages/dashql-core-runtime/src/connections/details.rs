//! The details of a connection: its connector, the params of its setup, the error of the setup and its channel.

use std::collections::BTreeMap;
use std::fmt;

use super::params::{ConnectionParams, ConnectorType, JsonObject};
use crate::handles::HandleEffect;
use crate::http::Headers;
use crate::hyper::HyperHttpChannel;
use crate::salesforce::SharedSalesforceChannel;
use crate::trino::SharedTrinoChannel;

/// Milliseconds since the Unix epoch. The host passes the time with an action, the reducer reads no clock.
pub type Timestamp = f64;

/// A channel of the host. The channel of a connection is a handle of the host (`crate::handles`), a setup names the
/// channels of its run by ids of the run.
pub type ChannelId = crate::handles::Handle;

/// An error with a message and optional details, e.g. a failed channel setup
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DetailedError {
    /// The error message
    pub message: String,
    /// The details, empty without any
    pub data: BTreeMap<String, String>,
}

impl DetailedError {
    /// An error with a message
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), data: BTreeMap::new() }
    }
}

/// The PKCE challenge of an OAuth flow, the setup that generated it keeps it
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OAuthPkceChallenge {
    /// The challenge
    pub value: String,
    /// The verifier
    pub verifier: String,
}

/// The channel of a connection once it is ready. The connection owns it: a channel that the connection replaces or lets
/// go of is closed.
#[derive(Clone, PartialEq)]
pub enum ConnectionChannel {
    /// A channel that the platform holds, by its handle: the embedded Hyper, or Hyper over gRPC through the native proxy
    Platform(ChannelId),
    /// A Trino server, with the auth and the access token
    Trino(SharedTrinoChannel),
    /// The HTTP API of a Hyper with the headers of every request, e.g. the token of a link
    HyperHttp { channel: HyperHttpChannel, auth: Headers },
    /// The Hyper of Data Cloud with the tokens of the Salesforce login
    Salesforce(SharedSalesforceChannel),
}

impl ConnectionChannel {
    /// Refresh the credentials of the channel that are about to expire: the Data Cloud token of a Salesforce channel.
    /// The other channels hold no credentials that expire, or refresh them as their queries need it (Trino).
    pub async fn fresh<H: crate::http::HttpHost>(&self, host: &std::rc::Rc<H>) -> Result<(), String> {
        match self {
            ConnectionChannel::Salesforce(channel) => channel.fresh(host).await,
            ConnectionChannel::Platform(_) | ConnectionChannel::Trino(_) | ConnectionChannel::HyperHttp { .. } => {
                Ok(())
            }
        }
    }

    /// The handle of a channel of the host, none for the channels that the connection speaks itself
    pub fn host_handle(&self) -> Option<ChannelId> {
        match self {
            ConnectionChannel::Platform(handle) => Some(*handle),
            _ => None,
        }
    }

    /// The Trino channel, none for other channels
    pub fn trino(&self) -> Option<&SharedTrinoChannel> {
        match self {
            ConnectionChannel::Trino(channel) => Some(channel),
            _ => None,
        }
    }

    /// The Salesforce channel, none for other channels
    pub fn salesforce(&self) -> Option<&SharedSalesforceChannel> {
        match self {
            ConnectionChannel::Salesforce(channel) => Some(channel),
            _ => None,
        }
    }
}

/// Names the kind only, never the credentials
impl fmt::Debug for ConnectionChannel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConnectionChannel::Platform(handle) => f.debug_tuple("Platform").field(handle).finish(),
            ConnectionChannel::Trino(channel) => f.debug_tuple("Trino").field(channel).finish(),
            ConnectionChannel::HyperHttp { channel, .. } => {
                f.debug_struct("HyperHttp").field("endpoint", &channel.client().endpoint().to_string()).finish()
            }
            ConnectionChannel::Salesforce(channel) => f.debug_tuple("Salesforce").field(channel).finish(),
        }
    }
}

/// The catalog and schema of the relations that unqualified statements create or drop
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogNameDefaults {
    /// The database, empty if there is none
    pub database_name: String,
    /// The schema, empty if there is none
    pub schema_name: String,
}

/// The details of a connection
#[derive(Debug, Clone, PartialEq)]
pub struct ConnectionDetails {
    /// The connector
    pub connector: ConnectorType,
    /// The params of the connector that the setup uses, the params of the connector without the field around them
    pub setup_params: Option<JsonObject>,
    /// The error of the last setup: of the login, the channel or the health check
    pub error: Option<DetailedError>,
    /// The channel, once it is ready
    pub channel: Option<ConnectionChannel>,
}

impl ConnectionDetails {
    /// The details of a connection with params
    pub fn new(params: &ConnectionParams) -> Self {
        Self { connector: params.connector, setup_params: Some(params.params.clone()), error: None, channel: None }
    }

    /// The details of a new connection of a connector
    pub fn default_for(connector: ConnectorType) -> Self {
        Self::new(&ConnectionParams::default_for(connector))
    }

    /// The setup params as connection params
    pub fn connection_params(&self) -> Option<ConnectionParams> {
        self.setup_params.as_ref().map(|params| ConnectionParams::new(self.connector, params.clone()))
    }

    /// The database and schema of the relations that unqualified statements create or drop. They match the names that
    /// the catalog loader gives the relations of the connection.
    pub fn catalog_name_defaults(&self) -> CatalogNameDefaults {
        self.connector.connector().catalog_name_defaults(self.setup_params.as_ref())
    }

    /// Reset the setup of a connection that is reset or deleted: close the channel and forget the error. The setup
    /// params stay.
    pub(crate) fn reset(&mut self, effects: &mut Vec<HandleEffect>) {
        replace_channel(&mut self.channel, None, effects);
        self.error = None;
    }
}

/// Replace the channel of a connection. The connection owns its channels: a channel of the host that it replaces is
/// closed, one that it speaks itself goes with it.
pub(crate) fn replace_channel(
    slot: &mut Option<ConnectionChannel>,
    channel: Option<ConnectionChannel>,
    effects: &mut Vec<HandleEffect>,
) {
    let previous = std::mem::replace(slot, channel);
    let kept = slot.as_ref().and_then(ConnectionChannel::host_handle);
    if let Some(handle) =
        previous.as_ref().and_then(ConnectionChannel::host_handle).filter(|handle| Some(*handle) != kept)
    {
        effects.push(HandleEffect::Close { handle });
    }
}
