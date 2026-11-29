//! The commands of the tests of the app, `--test-control`, only in builds with the feature `test_switches`
//! (`//packages/dashql-tauri:trust_attack_test`, `:lifecycle_test`).
//!
//! The test reads the lines that the app prints and writes commands to its stdin, one per line:
//!
//! - `release-port`: stop the server of the app, close its connections, and say so when the port is free. A rogue
//!   server of the test takes the port, with another certificate;
//! - `attack`: the page loads from the origin in every way it can: a dynamic import, a module worker, a classic
//!   worker, a fetch, the engine's worker again, then a reload. The pin has to refuse every one of them;
//! - `stats`: print what the trust hook decided and what the server of the app served;
//! - `resize <width> <height>`: the logical size of the window, e.g. for the narrow layouts;
//! - `traffic-lights`: where the close, minimize and zoom buttons are, `__DASHQL_CONTROL__ {"trafficLights": ...}`;
//! - `eval <script>`: run the body of an async function in the page, print what it returns as
//!   `__DASHQL_EVAL__ {json}`, or `{"error": ...}`. For looking into the page by hand;
//! - `dialogs accept|dismiss|show`: answer `alert`, `confirm` and `prompt` of the page without showing them, OK or
//!   Cancel, and print each as `__DASHQL_DIALOG__ {...}` (src/js_dialogs.rs); `show` shows them again;
//! - `close`: close the main window as its close button does;
//! - `reopen`: open the main window again, as a click on the Dock does;
//! - `terminate`: quit the app as Cmd+Q does, `-[NSApplication terminate:]`;
//! - `quit`: exit with 0, without a flush.

use std::io::BufRead;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{AppHandle, Manager, Runtime};

use crate::server::{port, ServerHandle, ServerStats};
use crate::trust;

/// What the page tries once the rogue holds the port. Every load is a new connection to the origin
pub const ATTACK_SCRIPT: &str = r#"(async () => {
    const worker = (url, options) => new Promise((resolve) => {
        const w = new Worker(url, options);
        w.onerror = () => resolve("error");
        w.onmessage = () => resolve("message");
        setTimeout(() => resolve("timeout"), 3000);
    });
    const attempt = async (f) => { try { await f(); } catch (e) {} };
    await attempt(() => import("/attack/module.js?attack"));
    await attempt(() => fetch("/index.html?attack", { cache: "no-store" }));
    await attempt(() => worker("/attack/module_worker.js?attack", { type: "module" }));
    await attempt(() => worker("/attack/classic_worker.js?attack"));
    const engine = performance.getEntriesByType("resource").map((e) => e.name).find((n) => /worker[^/]*\.js/.test(n));
    if (engine) await attempt(() => worker(engine + (engine.includes("?") ? "&" : "?") + "attack", { type: "module" }));
    setTimeout(() => location.reload(), 200);
})();"#;

/// The body of an async function, its result reported through the host
fn eval_script(body: &str) -> String {
    format!(
        r#"(async () => {{
    let result;
    try {{ result = await (async () => {{ {body} }})(); }} catch (e) {{ result = {{ error: e && e.stack ? String(e) + "\n" + e.stack : String(e) }}; }}
    const internals = window.__TAURI_INTERNALS__;
    const channel = "__CHANNEL__:" + internals.transformCallback(() => {{}});
    internals.invoke("host", {{ op: "test.print", args: result === undefined ? null : result, onEvent: channel }});
}})();"#
    )
}

fn say(line: serde_json::Value) {
    println!("__DASHQL_CONTROL__ {line}");
}

/// Read the commands from stdin on a thread of its own
pub fn start<R: Runtime>(app: AppHandle<R>, server: ServerHandle, stats: Arc<ServerStats>) {
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            match line.trim() {
                "release-port" => {
                    server.stop();
                    say(json!({ "released": wait_for_free_port(Duration::from_secs(10)) }));
                }
                "attack" => {
                    let evaluated = app
                        .get_webview_window(crate::MAIN_WINDOW)
                        .map(|window| window.eval(ATTACK_SCRIPT).is_ok())
                        .unwrap_or(false);
                    say(json!({ "attacked": evaluated }));
                }
                "stats" => {
                    println!(
                        "__DASHQL_TRUST__ {}",
                        json!({ "trust": trust::STATS.to_json(), "server": stats.to_json() })
                    );
                }
                "quit" => app.exit(0),
                "reopen" => {
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || crate::reopen(&handle));
                }
                "close" => {
                    if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) {
                        let _ = window.close();
                    }
                }
                #[cfg(target_os = "macos")]
                "terminate" => {
                    let _ = app.run_on_main_thread(|| {
                        // SAFETY: on the main thread
                        unsafe {
                            let ns_app: *mut objc2::runtime::AnyObject =
                                objc2::msg_send![objc2::class!(NSApplication), sharedApplication];
                            // From the run loop, outside of this callback of tao, as the Quit of the menu
                            let nil: *mut objc2::runtime::AnyObject = std::ptr::null_mut();
                            let () = objc2::msg_send![
                                ns_app,
                                performSelector: objc2::sel!(terminate:),
                                withObject: nil,
                                afterDelay: 0.0f64
                            ];
                        }
                    });
                }
                command if command.starts_with("resize ") => {
                    let size = command.strip_prefix("resize ").unwrap_or_default();
                    let size: Vec<f64> = size.split_whitespace().filter_map(|n| n.parse().ok()).collect();
                    let resized = match (size.as_slice(), app.get_webview_window(crate::MAIN_WINDOW)) {
                        ([width, height], Some(window)) => {
                            window.set_size(tauri::LogicalSize::new(*width, *height)).is_ok()
                        }
                        _ => false,
                    };
                    say(json!({ "resized": resized }));
                }
                #[cfg(target_os = "macos")]
                "traffic-lights" => {
                    let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) else { continue };
                    let Ok(ns_window) = window.ns_window() else { continue };
                    let ns_window = ns_window as usize;
                    let _ = app.run_on_main_thread(move || {
                        // SAFETY: the NSWindow of the main window, on the main thread
                        let frames =
                            unsafe { crate::traffic_lights::frames(ns_window as *mut objc2::runtime::AnyObject) };
                        say(json!({ "trafficLights": frames }));
                    });
                }
                command if command.starts_with("dialogs ") => {
                    let answer = match command.strip_prefix("dialogs ").unwrap_or_default() {
                        "accept" => Some(crate::js_dialogs::TestAnswer::Accept),
                        "dismiss" => Some(crate::js_dialogs::TestAnswer::Dismiss),
                        _ => None,
                    };
                    crate::js_dialogs::answer_for_tests(answer);
                    say(json!({ "dialogs": format!("{answer:?}") }));
                }
                command if command.starts_with("eval ") => {
                    let script = eval_script(command.strip_prefix("eval ").unwrap_or_default());
                    if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) {
                        let _ = window.eval(&script);
                    }
                }
                "" => {}
                other => say(json!({ "unknown": other })),
            }
        }
    });
}

/// Wait until the port binds again, the server thread has dropped the listener and every connection
fn wait_for_free_port(timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if std::net::TcpListener::bind(("127.0.0.1", port())).is_ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}
