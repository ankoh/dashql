//! Signals between the tasks of one thread: a value sent once, and a condition that tasks wait for. A future that can be
//! cancelled runs with a `CancellationToken` (`crate::http`).

use std::cell::RefCell;
use std::future::{poll_fn, Future};
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context, Poll, Waker};

struct Slot<T> {
    value: Option<T>,
    closed: bool,
    waker: Option<Waker>,
}

/// Sends one value to its receiver
pub struct Sender<T> {
    slot: Rc<RefCell<Slot<T>>>,
}

/// Receives the value of its sender, none if the sender was dropped without sending
pub struct Receiver<T> {
    slot: Rc<RefCell<Slot<T>>>,
}

/// A channel for one value
pub fn oneshot<T>() -> (Sender<T>, Receiver<T>) {
    let slot = Rc::new(RefCell::new(Slot { value: None, closed: false, waker: None }));
    (Sender { slot: slot.clone() }, Receiver { slot })
}

impl<T> Sender<T> {
    /// Send the value. The receiver wakes up later, never within the call.
    pub fn send(self, value: T) {
        let waker = {
            let mut slot = self.slot.borrow_mut();
            slot.value = Some(value);
            slot.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake();
        }
    }
}

impl<T> Drop for Sender<T> {
    fn drop(&mut self) {
        let waker = {
            let mut slot = self.slot.borrow_mut();
            slot.closed = true;
            slot.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake();
        }
    }
}

impl<T> Future for Receiver<T> {
    type Output = Option<T>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<T>> {
        let mut slot = self.slot.borrow_mut();
        if let Some(value) = slot.value.take() {
            return Poll::Ready(Some(value));
        }
        if slot.closed {
            return Poll::Ready(None);
        }
        slot.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

/// Wakes the tasks that wait for a condition. The state that the condition reads is elsewhere, whoever changes it
/// notifies.
#[derive(Default)]
pub struct Notify {
    wakers: RefCell<Vec<Waker>>,
}

impl Notify {
    /// The state changed, the waiting tasks check their conditions again. They wake up later, never within the call.
    pub fn notify(&self) {
        let wakers = std::mem::take(&mut *self.wakers.borrow_mut());
        for waker in wakers {
            waker.wake();
        }
    }

    /// Wait until a condition holds. It is checked right away and after every change.
    pub async fn until(&self, mut condition: impl FnMut() -> bool) {
        self.wait_for(|| condition().then_some(())).await
    }

    /// Wait until the state yields a value. It is read right away and after every change.
    pub async fn wait_for<T>(&self, mut read: impl FnMut() -> Option<T>) -> T {
        poll_fn(|cx| {
            if let Some(value) = read() {
                return Poll::Ready(value);
            }
            let mut wakers = self.wakers.borrow_mut();
            if !wakers.iter().any(|waker| waker.will_wake(cx.waker())) {
                wakers.push(cx.waker().clone());
            }
            Poll::Pending
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::future::join;
    use futures_util::FutureExt;
    use std::cell::Cell;

    #[test]
    fn a_condition_is_checked_again_after_every_change() {
        let (changed, count) = (Notify::default(), Cell::new(0));
        let mut both = Box::pin(join(
            changed.until(|| count.get() > 0),
            changed.wait_for(|| Some(count.get()).filter(|count| *count > 1)),
        ));
        assert_eq!(both.as_mut().now_or_never(), None);
        for (value, expected) in [(1, None), (2, Some(((), 2)))] {
            count.set(value);
            changed.notify();
            assert_eq!(both.as_mut().now_or_never(), expected);
        }
        assert!(changed.wakers.borrow().is_empty());
    }
}
