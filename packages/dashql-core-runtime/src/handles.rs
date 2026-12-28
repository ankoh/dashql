//! The handles of the host: the JavaScript objects that a state names by a number, e.g. the channel of a connection,
//! or the result table of a query. See docs/design/dashql_runtime.md.
//!
//! The host keeps the objects in one table and hands a handle over with the action that gives the object to a state.
//! From then on the state owns the handle: it keeps it where it keeps the object and releases it with an effect when
//! it lets go of it, also right away when the action didn't take it, e.g. the result of a query that finished already.
//! An action that fails leaves the handle with the caller.

use serde::Serialize;

/// The handle of an object of the host. The host never gives out a handle twice.
pub type Handle = u32;

/// What the host does with the object of a handle that a state let go of
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum HandleEffect {
    /// Forget the object
    Release { handle: Handle },
    /// Close the object, e.g. a channel, and forget it
    Close { handle: Handle },
}
