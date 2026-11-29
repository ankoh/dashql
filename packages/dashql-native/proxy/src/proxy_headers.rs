use http::HeaderMap;

use crate::status::Status;

pub const HEADER_PREFIX: &'static str = "dashql-";
pub const HEADER_NAME_METHOD: &'static str = "dashql-method";
pub const HEADER_NAME_ENDPOINT: &'static str = "dashql-endpoint";
pub const HEADER_NAME_TLS: &'static str = "dashql-tls";
pub const HEADER_NAME_TLS_CLIENT_KEY: &'static str = "dashql-tls-client-key";
pub const HEADER_NAME_TLS_CLIENT_CERT: &'static str = "dashql-tls-client-cert";
pub const HEADER_NAME_TLS_CACERTS: &'static str = "dashql-tls-cacerts";
pub const HEADER_NAME_PATH: &'static str = "dashql-path";
pub const HEADER_NAME_SEARCH_PARAMS: &'static str = "dashql-search-params";
pub const HEADER_NAME_CHANNEL_ID: &'static str = "dashql-channel-id";
pub const HEADER_NAME_STREAM_ID: &'static str = "dashql-stream-id";
pub const HEADER_NAME_READ_TIMEOUT: &'static str = "dashql-read-timeout";
pub const HEADER_NAME_BATCH_TIMEOUT: &'static str = "dashql-batch-timeout";
pub const HEADER_NAME_BATCH_BYTES: &'static str = "dashql-batch-bytes";
pub const HEADER_NAME_BATCH_EVENT: &'static str = "dashql-batch-event";
pub const HEADER_NAME_RESPONSE_STARTED: &'static str = "dashql-response-started";
pub const HEADER_NAME_BATCH_MESSAGES: &'static str = "dashql-batch-messages";
pub const HEADER_NAME_GRPC_STATUS: &'static str = "dashql-grpc-status";
/// The terse gRPC status message, percent-encoded like the `grpc-message` trailer.
pub const HEADER_NAME_GRPC_MESSAGE: &'static str = "dashql-grpc-message";
/// The base64-encoded `google.rpc.Status` from the `grpc-status-details-bin`
/// trailer (the gRPC richer error model). Carries Hyper's `ErrorInfo`.
pub const HEADER_NAME_GRPC_STATUS_DETAILS: &'static str = "dashql-grpc-status-details-bin";
pub const HEADER_NAME_ERROR: &'static str = "dashql-error";

/// Why a read of a stream ended its batch, the value of HEADER_NAME_BATCH_EVENT
#[derive(Debug, PartialEq)]
pub enum BatchEvent {
    StreamFinished,
    FlushAfterClose,
    FlushAfterTimeout,
    FlushAfterBytes,
}

impl BatchEvent {
    pub fn to_str(&self) -> &'static str {
        match self {
            BatchEvent::StreamFinished => "StreamFinished",
            BatchEvent::FlushAfterClose => "FlushAfterClose",
            BatchEvent::FlushAfterTimeout => "FlushAfterTimeout",
            BatchEvent::FlushAfterBytes => "FlushAfterBytes",
        }
    }
}

/// A header that the request must have, as text
pub fn require_string_header(headers: &HeaderMap, header: &'static str) -> Result<String, Status> {
    let value = headers.get(header).ok_or(Status::HeaderRequiredButMissing { header })?;
    let value = value.to_str().map_err(|e| Status::HeaderHasInvalidEncoding { header, message: e.to_string() })?;
    Ok(value.to_string())
}

/// A header that the request must have, as a number
pub fn require_usize_header(headers: &HeaderMap, header: &'static str) -> Result<usize, Status> {
    let value = require_string_header(headers, header)?;
    value.parse().map_err(|e: std::num::ParseIntError| Status::HeaderIsNotAnUsize { header, message: e.to_string() })
}
