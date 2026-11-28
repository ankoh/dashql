//! The one command of the app, `host(op, args, onEvent)` (docs/wip/tauri_migration.md).
//!
//! The page calls every member of `dashqlHost` through it (packages/dashql-app/src/host/tauri_bridge.ts): `op` names
//! the member, `args` are its arguments, and `onEvent` is the Channel over which the host pushes its events. The ACL
//! allows the command only to the main window on the origins of the app (src/lib.rs), and the command checks the
//! origin of the calling page once more.

use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{json, Value};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, Webview};

use crate::deep_link::{DeepLink, DeepLinkQueue};
use crate::flush::Flushes;
use crate::fs::FolderGrants;
use crate::smoke;

/// Where a deep link goes once the page listens
pub type DeepLinkReceiver = Box<dyn Fn(&DeepLink) + Send>;

/// What the command needs from the app
pub struct HostState {
    /// The origins whose pages may call the host, the loopback origin and, in development, Vite
    pub origins: Vec<String>,
    /// Set when the app runs as the startup smoke test
    pub smoke: Option<smoke::SmokeTest>,
    /// The folders that the page may access
    pub grants: Arc<FolderGrants>,
    /// The deep links until the page takes them
    pub deep_links: Mutex<DeepLinkQueue<DeepLinkReceiver>>,
    /// The page writes its changes before the window closes and the app quits
    pub flushes: Arc<Flushes>,
}

impl HostState {
    pub fn deep_links(&self) -> MutexGuard<'_, DeepLinkQueue<DeepLinkReceiver>> {
        self.deep_links.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// The origin of a URL as the page sees it, `https://127.0.0.1:47823`
pub fn origin_of(url: &tauri::Url) -> String {
    url.origin().ascii_serialization()
}

/// The string argument at `index`
fn string_arg(args: &Value, index: usize) -> Result<String, String> {
    args.get(index).and_then(Value::as_str).map(str::to_string).ok_or_else(|| format!("argument {index} is no string"))
}

/// Run blocking work, the file system, off the threads of the async runtime
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn host<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    op: String,
    args: Value,
    on_event: Channel<Value>,
) -> Result<Value, String> {
    let state = app.state::<HostState>();
    let url = webview.url().map_err(|e| e.to_string())?;
    let origin = origin_of(&url);
    if webview.label() != crate::MAIN_WINDOW || !state.origins.contains(&origin) {
        return Err(format!("the host doesn't answer {origin}"));
    }
    if let Some(operation) = op.strip_prefix("fs.") {
        let (grants, operation) = (state.grants.clone(), operation.to_string());
        return blocking(move || crate::fs::call(&grants, &operation, &args)).await;
    }
    match op.as_str() {
        "host.info" => Ok(json!({
            "host": "tauri",
            "platform": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "version": app.package_info().version.to_string(),
        })),
        "claimWorkbookFolder" => {
            let (grants, folder) = (state.grants.clone(), string_arg(&args, 0)?);
            Ok(json!(blocking(move || grants.claim_workbook_folder(std::path::Path::new(&folder))).await?))
        }
        "deepLinks.attach" => {
            let receiver: DeepLinkReceiver = Box::new(move |link: &DeepLink| {
                let _ = on_event.send(json!({ "type": "deepLink", "link": link.to_json() }));
            });
            let initial = state.deep_links().attach(receiver);
            Ok(Value::Array(initial.iter().map(DeepLink::to_json).collect()))
        }
        "flush.attach" => {
            state.flushes.attach(Box::new(move |event| on_event.send(event).is_ok()));
            Ok(Value::Null)
        }
        "flush.done" => {
            let id = args.get(0).and_then(Value::as_u64).ok_or("flush.done needs the id of the flush")?;
            state.flushes.done(id);
            Ok(Value::Null)
        }
        "openDirectory" => {
            let title = string_arg(&args, 0)?;
            let Some(folder) = crate::dialogs::pick_folder(&title).await else { return Ok(Value::Null) };
            let grants = state.grants.clone();
            let granted = folder.clone();
            blocking(move || grants.grant(&granted)).await?;
            Ok(json!(folder.to_string_lossy()))
        }
        "confirm" => {
            let options = args.get(0).ok_or("confirm needs its options")?;
            let message = options.get("message").and_then(Value::as_str).ok_or("confirm needs a message")?;
            let title = options.get("title").and_then(Value::as_str).ok_or("confirm needs a title")?;
            Ok(json!(crate::dialogs::confirm_reload(title, message).await))
        }
        "openExternal" => {
            let url = string_arg(&args, 0)?;
            let parsed = tauri::Url::parse(&url).map_err(|_| "Rejected external URL request")?;
            if parsed.scheme() != "https" {
                return Err("Rejected external URL request".into());
            }
            crate::system::open_url(parsed.as_str())?;
            Ok(Value::Null)
        }
        "setColorScheme" => {
            let theme = match string_arg(&args, 0)?.as_str() {
                "light" => Some(tauri::Theme::Light),
                "dark" => Some(tauri::Theme::Dark),
                "system" => None,
                _ => return Err("Rejected color scheme request".into()),
            };
            if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) {
                crate::set_color_scheme(&window, theme).map_err(|e| e.to_string())?;
            }
            Ok(Value::Null)
        }
        // The drag regions of the page, `data-electron-drag-region` (tauri_bridge.ts): WebKit has no
        // `-webkit-app-region`, the page asks on the mouse down
        #[cfg(desktop)]
        "window.startDragging" => {
            let window = app.get_webview_window(crate::MAIN_WINDOW).ok_or("the app has no window")?;
            window.start_dragging().map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        // A double click on a drag region zooms the window, as on a title bar
        #[cfg(desktop)]
        "window.toggleMaximize" => {
            let window = app.get_webview_window(crate::MAIN_WINDOW).ok_or("the app has no window")?;
            let maximized = window.is_maximized().map_err(|e| e.to_string())?;
            if maximized { window.unmaximize() } else { window.maximize() }.map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "startup.report" => match &state.smoke {
            Some(test) => {
                test.report(&app, args);
                Ok(Value::Null)
            }
            None => Err("the app runs no startup test".into()),
        },
        // What a script of `eval` returned, src/test_control.rs
        #[cfg(feature = "test_switches")]
        "test.print" if state.smoke.is_some() => {
            println!("__DASHQL_EVAL__ {args}");
            Ok(Value::Null)
        }
        _ => Err(format!("unknown op {op}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origins_are_scheme_host_and_port() {
        let origin = |url: &str| origin_of(&url.parse().unwrap());
        assert_eq!(origin("https://127.0.0.1:47823/index.html?a=1"), crate::server::ORIGIN);
        assert_eq!(origin("https://127.0.0.1:47823"), crate::server::ORIGIN);
        assert_ne!(origin("https://localhost:47823/"), crate::server::ORIGIN);
        assert_ne!(origin("http://127.0.0.1:47823/"), crate::server::ORIGIN);
        assert_eq!(origin("http://localhost:9002/"), "http://localhost:9002");
        assert_eq!(origin("about:blank"), "null");
    }

    #[test]
    fn string_arguments() {
        let args = json!(["a", 1]);
        assert_eq!(string_arg(&args, 0), Ok("a".into()));
        assert!(string_arg(&args, 1).is_err());
        assert!(string_arg(&args, 2).is_err());
    }
}
