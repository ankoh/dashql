//! The startup smoke test, `--smoke-test`: the app starts as it always does, waits until the page has started, and
//! exits with 0 when it is ready (`//packages/dashql-tauri:startup_smoke_test`).
//!
//! An initialization script waits for `__DASHQL_STARTUP__` of the page (packages/dashql-app/src/app/loading/
//! app_setup.ts) and reports it with the op `startup.report` of the host, the same way that every call of the page
//! reaches the host. The app prints `__DASHQL_STARTUP__ {json}`, with what the trust hook decided and what the server
//! served, and exits. Without a report the test fails after `TIMEOUT`.
//!
//! With `--smoke-reloads=<n>` the app loads the page again after each report, n times, the way the page does
//! (`reload` of src/lib.rs, a new web view), and prints every report. It exits after the last one or the first that
//! failed. On iOS a web process keeps the memory of the engines that stopped in it (E6 of
//! docs/reports/tauri_experiments.md), so this tests that every load gets a process of its own.
//!
//! The tests of the pin (`--test-control`) take the report as the sign that the page is ready, and the app goes on.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Runtime};

use crate::server::{origin, ServerStats};
use crate::trust;

/// The longest the page may take to start, the Electron smoke test waits as long
pub const TIMEOUT: Duration = Duration::from_secs(120);

/// The script that reports the startup of the page. It runs at the start of every document and does nothing in
/// frames, on `about:blank` and on other origins
pub fn script(origin: &str) -> String {
    format!(
        r#"(() => {{
    if (window !== window.top || location.origin !== {origin:?}) return;
    const deadline = Date.now() + {timeout};
    // The errors of the page go into the report, the app has no other way to show them
    const errors = [];
    const record = (kind, value) => {{
        if (errors.length < 50) errors.push(kind + ": " + String(value && value.stack ? value.stack : value).slice(0, 2000));
    }};
    for (const level of ["error", "warn"]) {{
        const original = console[level].bind(console);
        console[level] = (...args) => {{ record(level, args.map(String).join(" ")); original(...args); }};
    }}
    // The last lines of the log, where the start stopped
    const logs = [];
    for (const level of ["info", "log", "debug"]) {{
        const original = console[level].bind(console);
        console[level] = (...args) => {{
            logs.push(level + ": " + args.map((a) => (typeof a === "object" ? JSON.stringify(a) : String(a))).join(" ").slice(0, 500));
            if (logs.length > 40) logs.shift();
            original(...args);
        }};
    }}
    addEventListener("error", (event) => record("error event", event.error ?? event.message));
    addEventListener("unhandledrejection", (event) => record("unhandled rejection", event.reason));
    const report = (args) => {{
        const internals = window.__TAURI_INTERNALS__;
        const channel = "__CHANNEL__:" + internals.transformCallback(() => {{}});
        internals.invoke("host", {{ op: "startup.report", args, onEvent: channel }}).catch((error) => {{
            console.error("startup.report failed", error);
        }});
    }};
    const poll = () => {{
        const startup = globalThis.__DASHQL_STARTUP__;
        if (startup !== undefined) {{
            report({{
                ...startup,
                crossOriginIsolated: globalThis.crossOriginIsolated === true,
                bridge: typeof globalThis.dashqlHost === "object" && globalThis.dashqlHost !== null,
                origin: location.origin,
                errors,
            }});
        }} else if (Date.now() >= deadline) {{
            report({{ status: "timeout", errors, logs, text: (document.body?.innerText ?? "").slice(0, 3000) }});
        }} else {{
            setTimeout(poll, 100);
        }}
    }};
    poll();
}})();"#,
        timeout = TIMEOUT.as_millis(),
    )
}

/// The host the page has to report, `getAppHost()` of the app
pub const EXPECTED_HOST: &str = "tauri";

/// Did the page start as it must? Ready, as the host of the app, with the embedded HyperDB, isolated, with the bridge
pub fn passed(report: &Value) -> bool {
    report.get("status").and_then(Value::as_str) == Some("ready")
        && report.get("host").and_then(Value::as_str) == Some(EXPECTED_HOST)
        && report.get("embeddedDatabase").and_then(Value::as_str) == Some("hyperdb-wasm")
        && report.get("crossOriginIsolated").and_then(Value::as_bool) == Some(true)
        && report.get("bridge").and_then(Value::as_bool) == Some(true)
        && report.get("origin").and_then(Value::as_str) == Some(origin())
}

/// The smoke test of a launch
pub struct SmokeTest {
    server: Arc<ServerStats>,
    /// The test has its result, later reports don't count
    reported: Arc<AtomicBool>,
    /// The reports so far
    loads: AtomicUsize,
    /// The loads after the first one
    reloads: usize,
    /// Exit after the report, false for the tests of the pin
    exit: bool,
}

impl SmokeTest {
    /// Start the clock: without the last report the app exits with 1 after `TIMEOUT` per load
    pub fn start(server: Arc<ServerStats>, exit: bool, reloads: usize) -> SmokeTest {
        let reported = Arc::new(AtomicBool::new(false));
        let test =
            SmokeTest { server: server.clone(), reported: reported.clone(), loads: AtomicUsize::new(0), reloads, exit };
        let loads = u32::try_from(reloads + 1).unwrap_or(u32::MAX);
        std::thread::spawn(move || {
            std::thread::sleep(TIMEOUT.saturating_mul(loads) + Duration::from_secs(10));
            if !reported.swap(true, Ordering::SeqCst) {
                print_result(&json!({ "status": "no report" }), &server, false, None);
                std::process::exit(1);
            }
        });
        test
    }

    /// The page reported its startup: print it, then load the page again or exit. Without reloads only the first
    /// report counts, the page reports again after a reload
    pub fn report<R: Runtime>(&self, app: &AppHandle<R>, report: Value) {
        if self.reported.load(Ordering::SeqCst) {
            return;
        }
        let load = self.loads.fetch_add(1, Ordering::SeqCst);
        let passed = passed(&report);
        let last = !passed || load >= self.reloads;
        if last && self.reported.swap(true, Ordering::SeqCst) {
            return;
        }
        let mut page = report;
        if let (true, Some(fields)) = (self.reloads > 0, page.as_object_mut()) {
            fields.insert("load".into(), json!(load));
        }
        print_result(&page, &self.server, passed, Some(app.package_info().version.to_string()));
        if !last {
            if let Err(error) = crate::reload(app) {
                eprintln!("[dashql] the smoke test can't load the page again: {error}");
                self.reported.store(true, Ordering::SeqCst);
                if self.exit {
                    app.exit(1);
                }
            }
        } else if self.exit {
            app.exit(if passed { 0 } else { 1 });
        }
    }

    /// The app exits, a window closed or the system quit it: without a report that's a failure
    pub fn exiting(&self) {
        if self.exit && !self.reported.swap(true, Ordering::SeqCst) {
            print_result(&json!({ "status": "exited before a report" }), &self.server, false, None);
            std::process::exit(1);
        }
    }
}

/// The report with the version of the app, the one of its bundle (src/system.rs)
fn print_result(report: &Value, server: &ServerStats, passed: bool, version: Option<String>) {
    let output = json!({
        "passed": passed,
        "version": version,
        "page": report,
        "trust": trust::STATS.to_json(),
        "server": server.to_json(),
    });
    println!("__DASHQL_STARTUP__ {output}");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ready() -> Value {
        json!({
            "status": "ready",
            "host": EXPECTED_HOST,
            "embeddedDatabase": "hyperdb-wasm",
            "crossOriginIsolated": true,
            "bridge": true,
            "origin": origin(),
        })
    }

    #[test]
    fn passes_a_ready_page() {
        assert!(passed(&ready()));
    }

    #[test]
    fn fails_everything_else() {
        for (key, value) in [
            ("status", json!("error")),
            ("host", json!("web")),
            ("embeddedDatabase", Value::Null),
            ("crossOriginIsolated", json!(false)),
            ("bridge", json!(false)),
            ("origin", json!("http://localhost:9002")),
        ] {
            let mut report = ready();
            report[key] = value;
            assert!(!passed(&report), "{key}");
        }
        assert!(!passed(&json!({ "status": "timeout" })));
    }

    #[test]
    fn the_script_names_the_origin() {
        let script = script(origin());
        assert!(script.contains("\"https://127.0.0.1:47823\""));
        assert!(script.contains("startup.report"));
    }
}
