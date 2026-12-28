//! The views that show the profile of a query.

use std::cell::Cell;

use crate::host::signal::Notify;

/// Counts the views that show the profile of a query. The host keeps the count with the run of the query from its
/// registration on, so a view that shows the profile before the query started counts as well.
#[derive(Default)]
pub struct ProfileViewers {
    count: Cell<u32>,
    changed: Notify,
}

impl ProfileViewers {
    /// Is the profile of the query shown?
    pub fn profile_shown(&self) -> bool {
        self.count.get() > 0
    }

    /// A view starts (`delta` 1) or stops (-1) showing the profile. A Trino query fetches the plan and its statistics
    /// only while it shows.
    pub fn watch_profile(&self, delta: i32) {
        self.count.set(self.count.get().saturating_add_signed(delta));
        self.changed.notify();
    }

    /// Wait until the profile of the query is shown
    pub async fn until_profile_shown(&self) {
        self.changed.until(|| self.profile_shown()).await
    }
}
