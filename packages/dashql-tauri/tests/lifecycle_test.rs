//! The page writes its pending changes before the app ends (src/flush.rs): when its window closes and when the app
//! quits as Cmd+Q does. The host asks the page, waits for its answer, then closes or quits. On macOS the app outlives
//! its window and opens it again, like the Electron app. The app runs with `--test-control` (src/test_control.rs) on a
//! data store of the tests.
//!
//! The cases use the one port of the origin, they run one after the other.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;

#[path = "support/app.rs"]
mod app;
use app::{App, STARTUP};

/// The cases share the port
static PORT: Mutex<()> = Mutex::new(());

/// The app with the page ready
fn ready() -> App {
    let app = App::start(&[]);
    let startup = app.wait_for("__DASHQL_STARTUP__", STARTUP, |v| v.get("passed").is_some());
    assert_eq!(startup["passed"], Value::Bool(true), "the page didn't start: {startup}");
    app
}

/// The next flush of `reason` that the page answered
fn answered(app: &App, reason: &str) {
    let flush = app.wait_for("__DASHQL_FLUSH__", Duration::from_secs(10), |v| v["reason"] == reason);
    assert_eq!(flush["outcome"], "answered", "the page didn't write its changes: {flush}");
}

/// The page says it's ready, polled with `eval`
fn wait_until_ready(app: &mut App) {
    // Not before the page of the app: the window starts on about:blank, whose calls the host refuses
    app.wait_for("__DASHQL_PAGE__", STARTUP, |v| {
        v["event"] == "finished" && v["url"].as_str().is_some_and(|url| url.starts_with("https://"))
    });
    let deadline = Instant::now() + STARTUP;
    while Instant::now() < deadline {
        app.send("eval return globalThis.__DASHQL_STARTUP__?.status ?? null");
        let status = app.wait_for("__DASHQL_EVAL__", Duration::from_secs(10), |_| true);
        if status == "ready" {
            return;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    panic!("the page in the new window didn't start");
}

#[test]
fn a_port_collision_exits_without_loading_the_other_server_or_waiting_for_a_dialog() {
    let _port = PORT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let listener = std::net::TcpListener::bind("127.0.0.1:47823").expect("the other app takes the port");
    listener.set_nonblocking(true).unwrap();
    for args in ["--test-control", "--smoke-test"] {
        let mut child = std::process::Command::new(app::runfile("DASHQL_TAURI_APP"))
            .arg(args)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("the app starts");
        let deadline = Instant::now() + Duration::from_secs(10);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("the app waited for a dialog with {args}");
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        assert_eq!(status.code(), Some(3));
        let output = child.wait_with_output().unwrap();
        let message = String::from_utf8(output.stderr).unwrap();
        assert!(message.contains("another app is using 127.0.0.1:47823"), "{message}");
        assert!(message.contains("iOS Simulator"), "{message}");
        assert!(output.stdout.is_empty(), "the page started despite the collision");
        assert_eq!(listener.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
    }
}

#[test]
fn closing_the_window_waits_for_the_page_and_keeps_the_app() {
    let _port = PORT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut app = ready();
    app.send("close");
    answered(&app, "close");
    app.wait_for("__DASHQL_EXIT__", Duration::from_secs(10), |v| v["event"] == "Destroyed");
    // The app of the Mac outlives its window, the Dock opens it again
    std::thread::sleep(Duration::from_secs(1));
    assert!(app.wait_exit(Duration::from_millis(100)).is_none(), "the app ended with its window");
    app.send("reopen");
    wait_until_ready(&mut app);
    // The new window waits for its page too
    app.send("close");
    answered(&app, "close");
    app.quit();
}

#[test]
fn quitting_waits_for_the_page() {
    let _port = PORT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut app = ready();
    app.send("terminate");
    answered(&app, "quit");
    let status = app.wait_exit(Duration::from_secs(15)).expect("the app still runs after the quit");
    assert!(status.success(), "the app ended with {status}");
}
