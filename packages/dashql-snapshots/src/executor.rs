//! An executor of a single thread that polls its tasks until none can make progress, and a `block_on` on it: the
//! tests of the runtime and the storage and the snapshot encoders that drive them share it

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::future::Future;
use std::pin::{pin, Pin};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Wake, Waker};

use dashql_core_runtime::host::{Host, LocalTask, LogLevel};
use dashql_core_runtime::settings::RuntimeSettings;

struct TaskWaker {
    id: u64,
    queue: Arc<Mutex<VecDeque<u64>>>,
}

impl Wake for TaskWaker {
    fn wake(self: Arc<Self>) {
        self.queue.lock().unwrap().push_back(self.id);
    }
}

/// The tasks of a test, polled when they were woken
#[derive(Default)]
pub struct Executor {
    tasks: RefCell<HashMap<u64, LocalTask>>,
    queue: Arc<Mutex<VecDeque<u64>>>,
    next_id: Cell<u64>,
}

impl Executor {
    pub fn spawn(&self, task: LocalTask) {
        let id = self.next_id.get();
        self.next_id.set(id + 1);
        self.tasks.borrow_mut().insert(id, task);
        self.queue.lock().unwrap().push_back(id);
    }

    /// Poll the tasks until none can make progress
    pub fn run_until_stalled(&self) {
        loop {
            let Some(id) = self.queue.lock().unwrap().pop_front() else { return };
            let Some(mut task) = self.tasks.borrow_mut().remove(&id) else { continue };
            let waker = Waker::from(Arc::new(TaskWaker { id, queue: self.queue.clone() }));
            if task.as_mut().poll(&mut Context::from_waker(&waker)).is_pending() {
                self.tasks.borrow_mut().insert(id, task);
            }
        }
    }
}

/// Whether the future of `block_on` was woken
struct Woken(AtomicBool);

impl Wake for Woken {
    fn wake(self: Arc<Self>) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Run a future with the tasks of an executor until it ends, then the tasks that it left until they stall. Panics if
/// the future stalls.
pub fn block_on<F: Future>(executor: &Executor, future: F) -> F::Output {
    let woken = Arc::new(Woken(AtomicBool::new(true)));
    let waker = Waker::from(woken.clone());
    let mut future = pin!(future);
    loop {
        if woken.0.swap(false, Ordering::SeqCst) {
            if let Poll::Ready(output) = future.as_mut().poll(&mut Context::from_waker(&waker)) {
                executor.run_until_stalled();
                return output;
            }
        }
        executor.run_until_stalled();
        assert!(woken.0.load(Ordering::SeqCst), "the future stalled");
    }
}

/// `block_on` of a future that spawns no tasks
pub fn block_on_alone<F: Future>(future: F) -> F::Output {
    block_on(&Executor::default(), future)
}

/// The time and the timers of a test
#[derive(Default)]
struct Clock {
    now: Cell<u64>,
    /// The waiting timers with their tasks, by the time they fire at and the order they were started in
    timers: RefCell<BTreeMap<(u64, u64), Option<Waker>>>,
    next_timer: Cell<u64>,
}

/// A timer of the clock, dropping it clears the timer
struct Sleep {
    clock: Rc<Clock>,
    key: (u64, u64),
}

impl Future for Sleep {
    type Output = ();

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        match self.clock.timers.borrow_mut().get_mut(&self.key) {
            Some(waker) => {
                *waker = Some(cx.waker().clone());
                Poll::Pending
            }
            None => Poll::Ready(()),
        }
    }
}

impl Drop for Sleep {
    fn drop(&mut self) {
        self.clock.timers.borrow_mut().remove(&self.key);
    }
}

/// A host of a test: the tasks run on an executor of a single thread, the time passes only when the test advances it
#[derive(Default)]
pub struct TestHost {
    executor: Executor,
    clock: Rc<Clock>,
}

impl TestHost {
    /// Advance the time. The timers fire in order, the tasks run after each until none can make progress.
    pub fn advance(&self, ms: u64) {
        let until = self.clock.now.get() + ms;
        loop {
            self.executor.run_until_stalled();
            let first = self.clock.timers.borrow().keys().next().copied().filter(|(at, _)| *at <= until);
            let Some(key) = first else { break };
            self.clock.now.set(key.0);
            let waker = self.clock.timers.borrow_mut().remove(&key).flatten();
            if let Some(waker) = waker {
                waker.wake();
            }
        }
        self.clock.now.set(until);
    }

    /// The timers that wait
    pub fn timers(&self) -> usize {
        self.clock.timers.borrow().len()
    }
}

impl Host for TestHost {
    fn now(&self) -> f64 {
        self.clock.now.get() as f64
    }

    fn sleep(&self, ms: f64) -> impl Future<Output = ()> + 'static {
        let timer = self.clock.next_timer.get();
        self.clock.next_timer.set(timer + 1);
        let key = (self.clock.now.get() + ms.max(0.0).round() as u64, timer);
        self.clock.timers.borrow_mut().insert(key, None);
        Sleep { clock: self.clock.clone(), key }
    }

    fn spawn(&self, task: LocalTask) {
        self.executor.spawn(task);
    }

    fn log(&self, _level: LogLevel, _message: &str, _details: &[(&str, &str)]) {}

    fn settings(&self) -> RuntimeSettings {
        RuntimeSettings::default()
    }
}

/// Let the other futures and tasks go first, like a call of the platform does
pub async fn yield_now() {
    let mut yielded = false;
    std::future::poll_fn(|cx| {
        if std::mem::replace(&mut yielded, true) {
            return Poll::Ready(());
        }
        cx.waker().wake_by_ref();
        Poll::Pending
    })
    .await
}
