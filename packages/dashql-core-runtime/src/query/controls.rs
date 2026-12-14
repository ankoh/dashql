//! What the views ask of a query while it runs.

use std::cell::Cell;

use crate::host::signal::Notify;

/// The controls of a query. The host keeps them with the run of the query from its registration on, so a view that
/// shows the profile before the query started counts as well.
#[derive(Default)]
pub struct QueryControls {
    /// The views that show the profile of the query
    profile_viewers: Cell<u32>,
    changed: Notify,
}

impl QueryControls {
    /// Is the profile of the query shown?
    pub fn profile_shown(&self) -> bool {
        self.profile_viewers.get() > 0
    }

    /// A view starts (`delta` 1) or stops (-1) showing the profile. A Trino query fetches the plan and its statistics
    /// only while it shows.
    pub fn watch_profile(&self, delta: i32) {
        self.profile_viewers.set(self.profile_viewers.get().saturating_add_signed(delta));
        self.changed.notify();
    }

    /// Wait until the profile of the query is shown
    pub async fn until_profile_shown(&self) {
        self.changed.until(|| self.profile_shown()).await
    }
}
