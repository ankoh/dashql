//! A task that runs once for everyone who waits for it, e.g. the refresh of a token that several queries need.

use std::cell::RefCell;
use std::future::Future;
use std::rc::Rc;

use futures_util::future::{FutureExt, Shared};

use super::{Host, LocalFuture};

/// The output of a task that runs, for every clone
pub type SharedOutput<T> = Shared<LocalFuture<T>>;

/// The slot of a shared task. Clones refer to the same slot.
pub struct SingleFlight<T: Clone> {
    running: Rc<RefCell<Option<SharedOutput<T>>>>,
}

impl<T: Clone> Clone for SingleFlight<T> {
    fn clone(&self) -> Self {
        Self { running: self.running.clone() }
    }
}

impl<T: Clone> Default for SingleFlight<T> {
    fn default() -> Self {
        Self { running: Rc::default() }
    }
}

impl<T: Clone + 'static> SingleFlight<T> {
    /// The task that runs, none if none runs
    pub fn running(&self) -> Option<SharedOutput<T>> {
        self.running.borrow().clone()
    }

    /// Start the task. The host runs it to its end, so a caller that stops waiting never stops it for the others.
    pub fn start<H: Host + ?Sized>(&self, host: &H, task: impl Future<Output = T> + 'static) -> SharedOutput<T> {
        let slot = self.running.clone();
        let task: LocalFuture<T> = Box::pin(async move {
            let output = task.await;
            slot.take();
            output
        });
        let task = task.shared();
        self.running.replace(Some(task.clone()));
        host.spawn(Box::pin(task.clone().map(|_| ())));
        task
    }
}
