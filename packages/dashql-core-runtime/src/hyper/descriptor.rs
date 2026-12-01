//! What the descriptor of the Hyper connector says about params: whether a connection reads the attachments of a
//! workbook. The params to share are `connections::sharing`.

use crate::connections::{ConnectionDetails, ConnectorType};
use crate::hyper::HyperProtocol;

/// Does a connection read the attachments of a workbook? The embedded Hyper reads them from OPFS.
pub fn reads_attachments(details: &ConnectionDetails) -> bool {
    details.connector_type() == ConnectorType::Hyper
        && HyperProtocol::of_params(details.setup_params.as_ref()) == HyperProtocol::Wasm
}
