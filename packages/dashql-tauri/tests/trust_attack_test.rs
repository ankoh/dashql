//! The pin against a rogue server on the port of the origin (docs/wip/tauri_migration.md, phase 0). The app runs with
//! `--test-control` (src/test_control.rs) on a data store of the tests:
//!
//! 1. with a wrong pin at the start, the page doesn't load: the server of the app answers no request;
//! 2. the page is ready, the app releases its port, a rogue server of this test takes it with another certificate,
//!    and the page loads from the origin in every way it can (imports, workers, the engine's worker, a reload). The
//!    rogue answers no request, every connection to it is cancelled by the pin.
//!
//! Both cases use the one port, they run one after the other.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use dashql_tauri::server;
use serde_json::Value;

#[path = "support/app.rs"]
mod app;
use app::{runfile, App, STARTUP};

/// The cases share the port
static PORT: Mutex<()> = Mutex::new(());

/// The rogue server, stopped when dropped, also when an assertion fails
struct Rogue(server::ServerHandle, Option<std::thread::JoinHandle<()>>);

impl Drop for Rogue {
    fn drop(&mut self) {
        self.0.stop();
        if let Some(thread) = self.1.take() {
            let _ = thread.join();
        }
    }
}

fn count(value: &Value, path: &[&str]) -> u64 {
    path.iter().fold(value, |value, key| &value[key]).as_u64().unwrap_or_else(|| panic!("no {path:?} in {value}"))
}

/// Poll the stats until `done` holds or the time is up, the last stats either way
fn poll_stats(app: &mut App, timeout: Duration, done: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + timeout;
    loop {
        let stats = app.stats();
        if done(&stats) || Instant::now() >= deadline {
            return stats;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

#[test]
fn a_wrong_pin_loads_nothing() {
    let _port = PORT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut app = App::start(&[format!("--test-pin={}", "00".repeat(32))]);
    app.wait_for("__DASHQL_TRUST__", Duration::from_secs(60), |v| v.get("hooked").is_some());
    let stats = poll_stats(&mut app, Duration::from_secs(30), |s| count(s, &["trust", "cancelled"]) >= 1);
    // A moment longer, for a retry of WebKit
    std::thread::sleep(Duration::from_secs(3));
    let stats = {
        let later = app.stats();
        assert!(count(&later, &["trust", "cancelled"]) >= count(&stats, &["trust", "cancelled"]));
        later
    };
    assert!(count(&stats, &["trust", "cancelled"]) >= 1, "the pin cancelled nothing: {stats}");
    assert_eq!(count(&stats, &["trust", "accepted"]), 0, "{stats}");
    assert_eq!(count(&stats, &["server", "requests"]), 0, "the server answered a page that refused it: {stats}");
    app.quit();
}

#[test]
fn a_server_swapped_in_the_middle_of_a_session_gets_no_request() {
    let _port = PORT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut app = App::start(&[]);
    let startup = app.wait_for("__DASHQL_STARTUP__", STARTUP, |v| v.get("passed").is_some());
    assert_eq!(startup["passed"], Value::Bool(true), "the page didn't start: {startup}");
    let before = app.stats();
    assert!(count(&before, &["trust", "accepted"]) >= 1, "{before}");

    // The app lets go of its port, the rogue takes it with a certificate of its own
    app.send("release-port");
    let released = app.wait_for("__DASHQL_CONTROL__", Duration::from_secs(15), |v| v.get("released").is_some());
    assert_eq!(released["released"], Value::Bool(true), "the app kept its port");
    let certificate = server::Certificate::generate().expect("a certificate");
    let listener = server::bind(server::port()).expect("the rogue takes the port");
    let (handle, thread) =
        server::serve(listener, certificate.tls_config().expect("tls"), runfile("DASHQL_TAURI_RENDERER"), None)
            .expect("the rogue serves");
    let rogue = Rogue(handle, Some(thread));

    app.send("attack");
    let attacked = app.wait_for("__DASHQL_CONTROL__", Duration::from_secs(15), |v| v.get("attacked").is_some());
    assert_eq!(attacked["attacked"], Value::Bool(true), "the page didn't run the attack");
    // The imports and fetch fail at once, the three workers wait up to 3 s each, then the page reloads
    let cancelled_before = count(&before, &["trust", "cancelled"]);
    let after =
        poll_stats(&mut app, Duration::from_secs(30), |s| count(s, &["trust", "cancelled"]) >= cancelled_before + 3);
    std::thread::sleep(Duration::from_secs(12));
    let after = {
        let later = app.stats();
        assert!(count(&later, &["trust", "cancelled"]) >= count(&after, &["trust", "cancelled"]));
        later
    };
    let rogue_stats = rogue.0.stats.to_json();
    drop(rogue);

    println!("before {before}\nafter {after}\nrogue {rogue_stats}");
    assert_eq!(count(&rogue_stats, &["requests"]), 0, "the rogue answered the page: {rogue_stats}");
    assert!(count(&rogue_stats, &["connections"]) >= 1, "the page never reached the rogue: {rogue_stats}");
    assert_eq!(
        count(&after, &["trust", "accepted"]),
        count(&before, &["trust", "accepted"]),
        "the pin accepted the rogue: {after}"
    );
    assert!(count(&after, &["trust", "cancelled"]) > cancelled_before, "the pin cancelled nothing: {after}");
    app.quit();
}
