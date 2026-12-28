//! Which catalog update a connection asks for next.
//!
//! The connection keeps what it asks for (`connections::CatalogUpdates`): a refresh that the user requested or that it
//! requested when it came online, the relations that executed statements touched and changed functions. `next_update`
//! reads it, the service (`super::service`) starts the update.

use crate::connections::{
    CatalogRefreshRequest, CatalogUpdateScope, ConnectionHealth, ConnectionState, Timestamp, MAX_TOUCHED_ATTEMPTS,
};

/// The wait before asking a connection again about the relations of executed statements, per failed attempt
pub const TOUCHED_RETRY_DELAY_MS: f64 = 2000.0;

/// What the loader does for a connection
#[derive(Debug, Clone, PartialEq)]
pub enum NextUpdate {
    /// The connection asks for nothing, or its next change decides
    Nothing,
    /// Look again at a time, for the next attempt after a failure
    WaitUntil(Timestamp),
    Start(CatalogUpdateScope),
}

/// The next update of a connection on which a number of queries run. One update runs at a time, on a connection that
/// is online. A requested refresh goes first. The relations of executed statements follow it, since the refresh may
/// have read them too early, and then the functions; both wait until the connection has room for another query, and
/// longer after every failure.
pub fn next_update(connection: &ConnectionState, active_queries: usize, now: Timestamp) -> NextUpdate {
    let updates = connection.catalog_updates();
    if connection.health() != ConnectionHealth::Online || updates.running.is_some() {
        return NextUpdate::Nothing;
    }
    match updates.requested {
        Some(CatalogRefreshRequest::Forced) => return NextUpdate::Start(CatalogUpdateScope::All),
        Some(CatalogRefreshRequest::Missing) if !updates.loaded_once => {
            return NextUpdate::Start(CatalogUpdateScope::All)
        }
        _ => {}
    }
    let scope = if !updates.touched_relations.is_empty() {
        CatalogUpdateScope::Relations(updates.touched_relations.clone())
    } else if updates.functions_touched {
        CatalogUpdateScope::Functions
    } else {
        return NextUpdate::Nothing;
    };
    let details = connection.details();
    let room = details.connector.connector().max_concurrent_queries(details.setup_params.as_ref());
    // Once the attempts are used up, the next statement or a refresh tries again
    if active_queries >= room || updates.touched_failures >= MAX_TOUCHED_ATTEMPTS {
        return NextUpdate::Nothing;
    }
    if updates.touched_failures > 0 {
        let retry_at = updates.last_finished_at + TOUCHED_RETRY_DELAY_MS * f64::from(updates.touched_failures);
        if retry_at > now {
            return NextUpdate::WaitUntil(retry_at);
        }
    }
    NextUpdate::Start(scope)
}
