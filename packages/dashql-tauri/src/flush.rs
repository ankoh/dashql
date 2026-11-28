//! The page writes its pending changes before its window closes and before the app quits, `onFlush` of the bridge
//! (docs/wip/tauri_migration.md, phase 2), like `flushRenderer` of packages/dashql-native/src/main.ts. The storage
//! writer of the app debounces its writes, the host asks the page over the Channel that the page attached and waits
//! until the page answers, at most `TIMEOUT`: a page that hangs can't keep the window open.
//!
//! src/lib.rs holds the close of the main window, and `quit` the quit of the app, until the flush is done.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

/// How long a close or a quit waits for the page, `RENDERER_FLUSH_TIMEOUT_MS` of Electron
pub const TIMEOUT: Duration = Duration::from_secs(5);

/// Sends an event to the page, false when the page is gone
pub type FlushSender = Box<dyn Fn(Value) -> bool + Send>;

/// What a flush came to
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The page wrote its changes
    Answered,
    /// The page didn't answer in time
    TimedOut,
    /// No page listens, or it is gone
    NoPage,
}

impl Outcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Outcome::Answered => "answered",
            Outcome::TimedOut => "timedOut",
            Outcome::NoPage => "noPage",
        }
    }
}

/// The flushes of the page, one listener at a time: a reload of the page attaches anew
#[derive(Default)]
pub struct Flushes {
    sender: Mutex<Option<FlushSender>>,
    next: AtomicU64,
    pending: Mutex<HashMap<u64, mpsc::Sender<()>>>,
    /// The main window flushed, its next close request closes it
    closing: AtomicBool,
    /// The app flushed for the quit, AppKit may terminate
    quitting: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Flushes {
    /// The page listens for flushes
    pub fn attach(&self, sender: FlushSender) {
        *lock(&self.sender) = Some(sender);
    }

    /// The page answered the flush `id`
    pub fn done(&self, id: u64) {
        if let Some(waiter) = lock(&self.pending).remove(&id) {
            let _ = waiter.send(());
        }
    }

    /// Ask the page to write its changes and wait for its answer, at most `timeout`. Blocks, never call it on the main
    /// thread: the answer of the page comes through it
    pub fn flush(&self, timeout: Duration) -> Outcome {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (waiter, answer) = mpsc::channel();
        lock(&self.pending).insert(id, waiter);
        let sent = match lock(&self.sender).as_ref() {
            Some(send) => send(json!({ "type": "flush", "id": id })),
            None => false,
        };
        let outcome = if !sent {
            Outcome::NoPage
        } else if answer.recv_timeout(timeout).is_ok() {
            Outcome::Answered
        } else {
            Outcome::TimedOut
        };
        lock(&self.pending).remove(&id);
        outcome
    }

    /// Should a close request of the main window wait for a flush first? Once it flushed, the window closes
    pub fn hold_close(&self) -> bool {
        !self.closing.load(Ordering::SeqCst) && !self.quitting.load(Ordering::SeqCst)
    }

    pub fn closed(&self) {
        self.closing.store(true, Ordering::SeqCst);
    }

    /// A new main window, its close waits for a flush again
    pub fn opened(&self) {
        self.closing.store(false, Ordering::SeqCst);
    }

    /// Should the quit wait for a flush first? True once, the first time
    pub fn hold_quit(&self) -> bool {
        !self.quitting.swap(true, Ordering::SeqCst)
    }
}

/// A flush with what the tests read: `__DASHQL_FLUSH__ {"reason":..,"outcome":..,"ms":..}`
pub fn flush_for(flushes: &Flushes, reason: &str, print: bool) -> Outcome {
    let started = Instant::now();
    let outcome = flushes.flush(TIMEOUT);
    if print {
        println!(
            "__DASHQL_FLUSH__ {}",
            json!({ "reason": reason, "outcome": outcome.as_str(), "ms": started.elapsed().as_millis() as u64 })
        );
    }
    outcome
}

/// The quit of the app waits for the flush: `applicationShouldTerminate:` of the app delegate of tao, which has none,
/// answers NSTerminateLater, and replies once the page flushed. That covers Cmd+Q, Quit in the Dock and a logout,
/// which end the app without an event that Tauri could hold
#[cfg(target_os = "macos")]
pub mod quit {
    use std::ffi::{c_void, CStr};
    use std::sync::OnceLock;

    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{ffi, msg_send, sel};

    /// Starts the flush, then calls `reply` from any thread. False to terminate at once
    pub type Hold = Box<dyn Fn() -> bool + Send + Sync>;

    static HOLD: OnceLock<Hold> = OnceLock::new();

    /// NSTerminateNow, NSTerminateLater of NSApplicationTerminateReply
    const TERMINATE_NOW: usize = 1;
    const TERMINATE_LATER: usize = 2;

    /// -applicationShouldTerminate:
    unsafe extern "C-unwind" fn should_terminate(_this: *mut AnyObject, _cmd: Sel, _app: *mut AnyObject) -> usize {
        match HOLD.get() {
            Some(hold) if hold() => TERMINATE_LATER,
            _ => TERMINATE_NOW,
        }
    }

    unsafe extern "C" {
        static _dispatch_main_q: c_void;
        fn dispatch_async_f(queue: *const c_void, context: *mut c_void, work: unsafe extern "C" fn(*mut c_void));
    }

    unsafe extern "C" fn reply_on_main(_: *mut c_void) {
        let app: *mut AnyObject = unsafe { msg_send![objc2::class!(NSApplication), sharedApplication] };
        let () = unsafe { msg_send![app, replyToApplicationShouldTerminate: true] };
    }

    /// Let AppKit terminate the app after NSTerminateLater, from any thread. The main queue of GCD and not the event
    /// loop of tao: a quit from within a callback of tao holds the events of tao until the quit ends, the reply too
    pub fn reply() {
        // SAFETY: the main queue, `dispatch_get_main_queue()`, takes work from any thread
        unsafe { dispatch_async_f(&raw const _dispatch_main_q, std::ptr::null_mut(), reply_on_main) };
    }

    /// Add `applicationShouldTerminate:` to the class of the app delegate and set the delegate again
    ///
    /// # Safety
    /// On the main thread, once AppKit launched the app
    pub unsafe fn install(hold: Hold) -> Result<String, String> {
        if HOLD.set(hold).is_err() {
            return Err("the quit is held already".into());
        }
        let app: *mut AnyObject = unsafe { msg_send![objc2::class!(NSApplication), sharedApplication] };
        let delegate: *mut AnyObject = unsafe { msg_send![app, delegate] };
        if delegate.is_null() {
            return Err("the app has no delegate".into());
        }
        let class: *const AnyClass = unsafe { ffi::object_getClass(delegate) };
        if class.is_null() {
            return Err("the app delegate has no class".into());
        }
        let name = unsafe { CStr::from_ptr(ffi::class_getName(class)) }.to_string_lossy().into_owned();
        let selector = sel!(applicationShouldTerminate:);
        let responded_before: bool = unsafe { msg_send![delegate, respondsToSelector: selector] };
        if responded_before {
            return Err(format!("the app delegate {name} decides the quit itself"));
        }
        // SAFETY: the signature of the selector, Q@:@ (NSUInteger; self, _cmd, sender)
        let imp: Imp = unsafe {
            std::mem::transmute::<unsafe extern "C-unwind" fn(_, _, _) -> usize, Imp>(
                should_terminate as unsafe extern "C-unwind" fn(_, _, _) -> usize,
            )
        };
        let added = unsafe { ffi::class_addMethod(class.cast_mut(), selector, imp, c"Q@:@".as_ptr()) };
        if !added.as_bool() {
            return Err(format!("could not add applicationShouldTerminate: to {name}"));
        }
        // AppKit may have asked the delegate what it answers when it was set
        let () = unsafe { msg_send![app, setDelegate: delegate] };
        Ok(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// A page that answers the flushes it gets
    fn answering(flushes: &Arc<Flushes>) -> FlushSender {
        let flushes = Arc::downgrade(flushes);
        Box::new(move |event: Value| {
            let id = event["id"].as_u64().expect("an id");
            assert_eq!(event["type"], "flush");
            let flushes = flushes.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(20));
                if let Some(flushes) = flushes.upgrade() {
                    flushes.done(id);
                }
            });
            true
        })
    }

    #[test]
    fn without_a_page_a_flush_ends_at_once() {
        let flushes = Flushes::default();
        let started = Instant::now();
        assert_eq!(flushes.flush(Duration::from_secs(5)), Outcome::NoPage);
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn a_page_that_is_gone_ends_the_flush_at_once() {
        let flushes = Flushes::default();
        flushes.attach(Box::new(|_| false));
        assert_eq!(flushes.flush(Duration::from_secs(5)), Outcome::NoPage);
    }

    #[test]
    fn the_flush_waits_for_the_answer_of_the_page() {
        let flushes = Arc::new(Flushes::default());
        flushes.attach(answering(&flushes));
        assert_eq!(flushes.flush(Duration::from_secs(5)), Outcome::Answered);
        assert_eq!(flushes.flush(Duration::from_secs(5)), Outcome::Answered);
        assert!(lock(&flushes.pending).is_empty());
    }

    #[test]
    fn a_page_that_hangs_times_out() {
        let flushes = Flushes::default();
        flushes.attach(Box::new(|_| true));
        let started = Instant::now();
        assert_eq!(flushes.flush(Duration::from_millis(100)), Outcome::TimedOut);
        assert!(started.elapsed() >= Duration::from_millis(100));
        assert!(lock(&flushes.pending).is_empty());
    }

    #[test]
    fn a_late_or_unknown_answer_is_ignored() {
        let flushes = Flushes::default();
        flushes.done(7);
        flushes.attach(Box::new(|_| true));
        assert_eq!(flushes.flush(Duration::from_millis(10)), Outcome::TimedOut);
        flushes.done(0);
    }

    #[test]
    fn a_close_and_a_quit_are_held_once() {
        let flushes = Flushes::default();
        assert!(flushes.hold_close());
        flushes.closed();
        assert!(!flushes.hold_close());
        flushes.opened();
        assert!(flushes.hold_close());

        let flushes = Flushes::default();
        assert!(flushes.hold_quit());
        assert!(!flushes.hold_quit());
        // The quit flushed, the windows close without another flush
        assert!(!flushes.hold_close());
    }
}
