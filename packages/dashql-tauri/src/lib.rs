//! The Tauri host of DashQL (docs/wip/tauri_migration.md, docs/design/tauri_origin.md).
//!
//! The app serves its bundle from `https://127.0.0.1:47823` (DashQL Dev from 47824, src/edition.rs) with a
//! certificate made at this launch, pins that certificate in the web view, and answers the page through one command,
//! `host`. The start goes:
//!
//! 1. bind the port, before any window: a taken port ends the start (the storage of the app is keyed by the origin,
//!    another port would be another, empty app);
//! 2. make the certificate and pin it, serve the bundle;
//! 3. allow `host` to the origin, as a capability added at run time;
//! 4. open the window on `about:blank`, hook the trust of the web view, then load the origin.

#[cfg(desktop)]
pub mod agent;
pub mod deep_link;
#[cfg(desktop)]
pub mod dialogs;
pub mod edition;
pub mod flush;
pub mod fs;
pub mod handoff;
pub mod host;
pub mod host_bytes;
pub mod js_dialogs;
pub mod native_proxy;
#[cfg(desktop)]
pub mod oauth_loopback;
pub mod server;
pub mod smoke;
pub mod start_error;
pub mod system;
#[cfg(feature = "test_switches")]
pub mod test_control;
#[cfg(target_os = "macos")]
pub mod traffic_lights;
pub mod trust;
#[cfg(desktop)]
pub mod updates;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

/// The label of the one window, the capability names it
pub const MAIN_WINDOW: &str = "main";

/// The origin of the Vite server of `pnpm dev`, allowed to call the host only in development builds
#[cfg(feature = "dev_origin")]
pub const DEV_ORIGIN: &str = "http://localhost:9002";

/// The WebKit data store of the smoke test and the tests of the pin, emptied before each of their launches. The
/// launches of the user keep the default store
const TEST_STORE: [u8; 16] = *b"dashql-tauri-tst";

/// The page backgrounds of the light and the dark color scheme, `--color_bg` of @akohn/dashql-react/styles/tokens.css
const WINDOW_BACKGROUND_LIGHT: tauri::window::Color = tauri::window::Color(0xf6, 0xf8, 0xfa, 0xff);
const WINDOW_BACKGROUND_DARK: tauri::window::Color = tauri::window::Color(0x22, 0x26, 0x2b, 0xff);

/// The arguments of a launch
#[derive(Debug, Default)]
pub struct Options {
    /// The folder of the bundle, `--renderer=<dir>`; the resources of the app otherwise
    pub renderer: Option<PathBuf>,
    /// `--smoke-test`: report the startup of the page and exit, see src/smoke.rs
    pub smoke_test: bool,
    /// `--smoke-reloads=<n>`: the smoke test loads the page again n times, each in a new web view (`reload`), and
    /// every load has to start the engine (docs/wip/tauri_migration.md, phase 5)
    pub smoke_reloads: usize,
    /// `--dev-server=<url>`: load the page from Vite instead of the bundle (development builds)
    pub dev_server: Option<String>,
    /// `--test-pin=<hex>`: pin another certificate than the one of the server (tests of the pin)
    pub test_pin: Option<[u8; 32]>,
    /// `--test-control`: read the commands of the tests of the pin from stdin, see src/test_control.rs
    pub test_control: bool,
    /// `--test-update-feed=<url>`, `--test-update-pubkey=<base64>` and `--test-update-executable=<path>`: the updates
    /// come from the feed of a test, signed with its key, and replace the bundle of that executable (tests/updates_test.rs)
    pub test_update_feed: Option<String>,
    pub test_update_pubkey: Option<String>,
    pub test_update_executable: Option<PathBuf>,
    /// `--dashql-cli=<path>`: the `dashql` command of the agents, the bundle has it in its resources (src/agent.rs)
    pub dashql_cli: Option<PathBuf>,
    /// `--test-data-dir=<path>`: the data folder of a test instead of a new one in the temp folder, e.g. with the
    /// handoff of the Electron app (tests/handoff_test.rs)
    pub test_data_dir: Option<PathBuf>,
}

impl Options {
    /// The options from the arguments of the process. Unknown arguments are ignored, macOS passes some of its own
    pub fn parse(args: impl Iterator<Item = String>) -> Result<Options, String> {
        let mut options = Options::default();
        for arg in args {
            if let Some(dir) = arg.strip_prefix("--renderer=") {
                options.renderer = Some(PathBuf::from(dir));
            } else if let Some(path) = arg.strip_prefix("--dashql-cli=") {
                options.dashql_cli = Some(PathBuf::from(path));
            } else if arg == "--smoke-test" {
                options.smoke_test = true;
            } else if let Some(count) = arg.strip_prefix("--smoke-reloads=") {
                options.smoke_reloads = count.parse().map_err(|_| format!("--smoke-reloads takes a count: {count}"))?;
            } else if let Some(url) = arg.strip_prefix("--dev-server=") {
                if !cfg!(feature = "dev_origin") {
                    return Err("--dev-server needs a development build".into());
                }
                options.dev_server = Some(url.to_string());
            } else if let Some(hex) = arg.strip_prefix("--test-pin=") {
                if !cfg!(feature = "test_switches") {
                    return Err("--test-pin needs a test build".into());
                }
                options.test_pin = Some(parse_sha256(hex)?);
            } else if let Some((name, value)) =
                arg.split_once('=').filter(|(name, _)| name.starts_with("--test-update-"))
            {
                if !cfg!(feature = "test_switches") {
                    return Err(format!("{name} needs a test build"));
                }
                match name {
                    "--test-update-feed" => options.test_update_feed = Some(value.to_string()),
                    "--test-update-pubkey" => options.test_update_pubkey = Some(value.to_string()),
                    "--test-update-executable" => options.test_update_executable = Some(PathBuf::from(value)),
                    _ => return Err(format!("unknown switch {name}")),
                }
            } else if let Some(path) = arg.strip_prefix("--test-data-dir=") {
                if !cfg!(feature = "test_switches") {
                    return Err("--test-data-dir needs a test build".into());
                }
                options.test_data_dir = Some(PathBuf::from(path));
            } else if arg == "--test-control" {
                if !cfg!(feature = "test_switches") {
                    return Err("--test-control needs a test build".into());
                }
                options.test_control = true;
            }
        }
        Ok(options)
    }
}

/// Where the updates come from: the feed of a test, or the releases for a packaged app. The bare binary of Bazel looks
/// for none, as in Electron, unless DASHQL_ENABLE_DEV_UPDATES is set
#[cfg(desktop)]
fn update_source(options: &Options, packaged: bool) -> Result<Option<updates::Source>, String> {
    match (&options.test_update_feed, &options.test_update_pubkey) {
        (Some(feed), Some(pubkey)) => Ok(Some(updates::Source {
            feed_base: feed.clone(),
            pubkey: pubkey.clone(),
            executable: options.test_update_executable.clone(),
        })),
        (None, None) => Ok(updates::Source::release().filter(|_| packaged)),
        _ => Err("--test-update-feed and --test-update-pubkey go together".into()),
    }
}

/// A SHA-256 in hex
pub fn parse_sha256(hex: &str) -> Result<[u8; 32], String> {
    let bytes = hex.as_bytes();
    if bytes.len() != 64 {
        return Err(format!("a SHA-256 has 64 hex digits, not {}", bytes.len()));
    }
    let mut out = [0u8; 32];
    for (byte, pair) in out.iter_mut().zip(bytes.chunks(2)) {
        let text = std::str::from_utf8(pair).map_err(|e| e.to_string())?;
        *byte = u8::from_str_radix(text, 16).map_err(|_| format!("{hex} is no hex"))?;
    }
    Ok(out)
}

/// The origins that may call `host`
fn host_origins() -> Vec<String> {
    let origins = vec![server::origin().to_string()];
    #[cfg(feature = "dev_origin")]
    let origins = {
        let mut origins = origins;
        origins.push(DEV_ORIGIN.to_string());
        origins
    };
    origins
}

/// May the main window navigate to `url`? The origins of the app and the empty page it starts on
fn may_navigate(url: &tauri::Url, origins: &[String]) -> bool {
    url.as_str() == "about:blank" || origins.iter().any(|origin| *origin == host::origin_of(url))
}

/// End a start that can't go on before the app runs. macOS prints why and exits; an iOS app must not quit, it shows
/// why in a window (src/start_error.rs)
fn fail_start(message: &str, code: i32) -> ! {
    eprintln!("[dashql] {message}");
    #[cfg(target_os = "ios")]
    {
        let _ = code;
        start_error::run(message)
    }
    #[cfg(not(target_os = "ios"))]
    std::process::exit(code)
}

/// End a start that can't go on while the app runs: as `fail_start`, iOS replaces the page with the reason
fn fail_running<R: Runtime>(app: &AppHandle<R>, message: &str, code: i32) {
    #[cfg(target_os = "ios")]
    {
        eprintln!("[dashql] {message}");
        let _ = code;
        start_error::show(app, message);
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = app;
        fail_start(message, code)
    }
}

/// The context of the app, from tauri.conf.json
fn context() -> tauri::Context {
    tauri::generate_context!()
}

/// The resources of the app. On iOS the bundle is flat, the resources lie beside the binary, and Tauri doesn't know
/// the folder
fn resource_dir<R: Runtime>(app: &tauri::App<R>) -> Result<PathBuf, Box<dyn std::error::Error>> {
    #[cfg(target_os = "ios")]
    {
        let _ = app;
        let binary = std::env::current_exe()?;
        Ok(binary.parent().ok_or("the app has no bundle")?.to_path_buf())
    }
    #[cfg(not(target_os = "ios"))]
    {
        Ok(app.path().resource_dir()?)
    }
}

/// The data folder of the user, `userData` of the Electron app: the folder of the edition in Application Support,
/// `DashQL` or `DashQL Dev`. On iOS the one of the container of the app, which Tauri doesn't know
fn user_data_dir<R: Runtime>(app: &tauri::App<R>) -> Result<PathBuf, Box<dyn std::error::Error>> {
    #[cfg(target_os = "ios")]
    {
        let _ = app;
        let home = std::env::var_os("HOME").ok_or("the app has no home folder")?;
        Ok(PathBuf::from(home).join("Library/Application Support").join(edition::Edition::current().name()))
    }
    #[cfg(not(target_os = "ios"))]
    {
        Ok(app.path().data_dir()?.join(edition::Edition::current().name()))
    }
}

/// The optional members of `dashqlHost` that this host has, the bridge leaves out the others (tauri_bridge.ts). iOS
/// has no harnesses, updates, loopback redirects, folder dialogs or window to drag, and loads the page again in a new
/// web view: a reload keeps the memory of the stopped engines in the web process (docs/wip/tauri_migration.md)
pub const BRIDGE_MEMBERS: &[&str] = if cfg!(desktop) {
    &["agent", "confirm", "dragRegions", "oauthLoopback", "openDirectory", "updates"]
} else {
    &["reload"]
};

/// The script that tells the bridge the members of the host, before the scripts of the page
fn bridge_script() -> String {
    format!(
        "Object.defineProperty(globalThis, '__DASHQL_TAURI_HOST__', {{ value: Object.freeze({{ members: Object.freeze({}) }}) }});",
        serde_json::json!(BRIDGE_MEMBERS)
    )
}

/// Load the page again in a new web view: the main window goes, and opens again once it is gone (`Destroyed` in
/// `run`). The page asked, it stopped its writers
pub fn reload<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let window = app.try_state::<Window>().ok_or("the app has no window")?;
    let main = app.get_webview_window(MAIN_WINDOW).ok_or("the app has no window")?;
    window.reloading.store(true, Ordering::SeqCst);
    if let Err(error) = main.destroy() {
        window.reloading.store(false, Ordering::SeqCst);
        return Err(error.to_string());
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let options = match Options::parse(std::env::args().skip(1)) {
        Ok(options) => options,
        Err(error) => fail_start(&error, 2),
    };

    // 1. The port of the edition, before anything else
    let listener = match server::bind(server::port()) {
        Ok(listener) => listener,
        Err(error) => {
            let edition = edition::Edition::current();
            let message = start_error::port_bind_message(edition, &error);
            #[cfg(target_os = "macos")]
            if !options.smoke_test && !options.test_control {
                // Finder launches have no terminal in which to see fail_start's stderr.
                rfd::MessageDialog::new()
                    .set_level(rfd::MessageLevel::Error)
                    .set_title(format!("{} can't start", edition.name()))
                    .set_description(&message)
                    .set_buttons(rfd::MessageButtons::Ok)
                    .show();
            }
            fail_start(&message, 3)
        }
    };
    // 2. The certificate of this launch and its pin
    let certificate = match server::Certificate::generate() {
        Ok(certificate) => certificate,
        Err(error) => fail_start(&format!("DashQL can't make its certificate: {error}"), 1),
    };
    let pin = options.test_pin.unwrap_or(certificate.sha256);
    if let Err(error) = trust::set_pin(pin) {
        fail_start(&error, 1);
    }
    let tls = match certificate.tls_config() {
        Ok(tls) => tls,
        Err(error) => fail_start(&format!("DashQL can't configure TLS: {error}"), 1),
    };

    #[cfg(desktop)]
    let packaged = system::bundle_version().is_some() || std::env::var_os("DASHQL_ENABLE_DEV_UPDATES").is_some();
    #[cfg(desktop)]
    let update_source = match update_source(&options, packaged) {
        Ok(source) => source,
        Err(error) => fail_start(&error, 2),
    };

    let origins = host_origins();
    let start_url = options.dev_server.clone().unwrap_or_else(|| format!("{}/", server::origin()));

    let builder = tauri::Builder::default().invoke_handler(tauri::generate_handler![host::host]);
    // Called from Rust only: no capability grants its commands to the page, src/updates.rs
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(desktop)]
    let plugin_source = update_source.clone();
    let builder = builder.setup(move |app| {
        // A failure of the start ends it on macOS, iOS shows it in place of the page
        let started = (|| -> Result<(), Box<dyn std::error::Error>> {
            let renderer = match &options.renderer {
                Some(renderer) => renderer.clone(),
                None => resource_dir(app)?.join("renderer"),
            };
            if !renderer.join("index.html").is_file() {
                return Err(format!("DashQL has no bundle at {}", renderer.display()).into());
            }
            // The ops with bytes, over the loopback server and not the IPC, src/host_bytes.rs
            let bytes_token = host_bytes::new_token()?;
            let handle = app.handle().clone();
            let handler: host_bytes::Handler = std::sync::Arc::new(move |op, args, bytes| {
                let app = handle.clone();
                Box::pin(async move {
                    tauri::async_runtime::spawn(host::bytes(app, op, args, bytes)).await.map_err(|e| e.to_string())?
                })
            });
            let route = host_bytes::Route { token: bytes_token.clone(), origins: origins.clone(), handler };
            let (server, _thread) = server::serve(listener, tls, renderer, Some(route))?;
            let server_stats = server.stats.clone();

            // 3. `host` for the main window on the origins of the app, nothing else, see build.rs
            let capability = serde_json::json!({
                "identifier": "loopback",
                "windows": [MAIN_WINDOW],
                "remote": { "urls": origins },
                "permissions": ["allow-host"],
            });
            app.add_capability(capability.to_string())?;

            let smoke = (options.smoke_test || options.test_control)
                .then(|| smoke::SmokeTest::start(server_stats.clone(), options.smoke_test, options.smoke_reloads));
            // The grants of the Electron app, `userData` of Electron. The tests keep theirs apart and empty
            let data_dir = if let Some(dir) = &options.test_data_dir {
                dir.clone()
            } else if options.smoke_test || options.test_control {
                std::env::temp_dir().join(format!("dashql-tauri-test-{}", std::process::id()))
            } else {
                user_data_dir(app)?
            };
            let grants = fs::FolderGrants::load(data_dir.join(fs::FOLDER_GRANTS_FILE))?;
            let mut deep_links = deep_link::DeepLinkQueue::default();
            for link in deep_link::parse_deep_links_from_command_line(
                std::env::args().skip(1).collect::<Vec<_>>().iter().map(String::as_str),
            ) {
                deep_links.push(link);
            }
            let flushes = std::sync::Arc::new(flush::Flushes::default());
            let print = smoke.is_some();
            app.manage(host::HostState {
                origins: origins.clone(),
                smoke,
                grants: std::sync::Arc::new(grants),
                deep_links: std::sync::Mutex::new(deep_links),
                flushes: flushes.clone(),
                bytes_token,
                handoff: std::sync::Arc::new(handoff::Handoff::new(data_dir.clone())),
            });
            #[cfg(desktop)]
            app.manage(oauth_loopback::Loopbacks::default());
            // The agents, docs/design/agent_integration.md. Without a `dashql` command no harness is available
            #[cfg(desktop)]
            {
                let resources = app.path().resource_dir().ok();
                let binary = agent::dashql_binary(options.dashql_cli.as_deref(), resources.as_deref());
                app.manage(agent::Agents::new(data_dir.join("agent"), binary));
            }
            #[cfg(desktop)]
            {
                let updates = updates::Updates::new(update_source, &app.package_info().version.to_string());
                // A launch of the user looks once at its start, as Electron does
                let check = updates.enabled() && !options.smoke_test && !options.test_control;
                app.manage(updates);
                if check {
                    let handle = app.handle().clone();
                    tauri::async_runtime::spawn(async move {
                        handle.state::<updates::Updates>().check(&handle).await;
                    });
                }
            }
            // Cmd+Q, Quit in the Dock and a logout wait until the page flushed, setup runs on the main thread after launch
            #[cfg(target_os = "macos")]
            {
                let handle = app.handle().clone();
                let hold: flush::quit::Hold = Box::new(move || {
                    if !flushes.hold_quit() {
                        return false;
                    }
                    let (flushes, handle) = (flushes.clone(), handle.clone());
                    std::thread::spawn(move || {
                        flush::flush_for(&flushes, "quit", print);
                        // An update that was downloaded installs at the quit, `autoInstallOnAppQuit` of Electron
                        if let Err(error) = handle.state::<updates::Updates>().install_downloaded() {
                            eprintln!("[dashql] the update was not installed: {error}");
                        }
                        flush::quit::reply();
                    });
                    true
                });
                // SAFETY: setup runs on the main thread, AppKit launched the app
                if let Err(error) = unsafe { flush::quit::install(hold) } {
                    eprintln!("[dashql] a quit won't wait for the page to write its changes: {error}");
                }
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (flushes, print);

            #[cfg(feature = "test_switches")]
            if options.test_control {
                test_control::start(app.handle().clone(), server, server_stats.clone());
            }
            #[cfg(not(feature = "test_switches"))]
            let _ = server;

            // 4. The window, empty until the trust of its web view is hooked. The tests run on a store of their own,
            // emptied first, never on the one of the user
            let window = Window {
                origins: origins.clone(),
                start_url: start_url.clone(),
                smoke_test: options.smoke_test,
                test_control: options.test_control,
                reloading: Arc::new(AtomicBool::new(false)),
            };
            app.manage(window.clone());
            if window.on_test_store() {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    // Runs before the removal, the main thread runs its tasks in order
                    if let Err(error) = handle.run_on_main_thread(initialize_webkit) {
                        fail_running(&handle, &format!("DashQL can't initialize WebKit: {error}"), 1);
                        return;
                    }
                    if let Err(error) = handle.remove_data_store(TEST_STORE).await {
                        // A store that was never made can't be removed either
                        eprintln!("[dashql] the store of the tests was not removed: {error}");
                    }
                    if let Err(error) = window.open(&handle) {
                        fail_running(&handle, &format!("DashQL can't open its window: {error}"), 1);
                    }
                });
            } else {
                window.open(app.handle())?;
            }
            Ok(())
        })();
        if let Err(error) = started {
            fail_running(app.handle(), &format!("DashQL can't start: {error}"), 1);
        }
        Ok(())
    });
    let mut context = context();
    // The binary doesn't know its version, the bundle does: the package script writes it into the Info.plist, so a
    // new version builds no new binary. The bare binary of Bazel stays 0.0.0
    if let Some(version) = system::bundle_version() {
        match version.parse() {
            Ok(version) => context.package_info_mut().version = version,
            Err(error) => fail_start(&format!("DashQL has an invalid version {version}: {error}"), 1),
        }
    }
    // The key of the updates is a constant of the build and the feed comes per check, the feeds of the tests are
    // plain HTTP
    #[cfg(desktop)]
    context
        .config_mut()
        .plugins
        .0
        .insert("updater".into(), updates::plugin_config(plugin_source.as_ref(), cfg!(feature = "test_switches")));
    let app = match builder.build(context) {
        Ok(app) => app,
        Err(error) => fail_start(&format!("DashQL failed: {error}"), 1),
    };
    app.run(|app, event| match event {
        // The main window closes once the page wrote its changes
        tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::CloseRequested { api, .. }, label, .. }
            if label == MAIN_WINDOW =>
        {
            let state = app.state::<host::HostState>();
            let print = state.smoke.is_some();
            if print {
                println!("__DASHQL_EXIT__ {}", serde_json::json!({ "window": label, "event": "CloseRequested" }));
            }
            if state.flushes.hold_close() {
                api.prevent_close();
                let (handle, flushes) = (app.clone(), state.flushes.clone());
                std::thread::spawn(move || {
                    flush::flush_for(&flushes, "close", print);
                    flushes.closed();
                    if let Some(window) = handle.get_webview_window(MAIN_WINDOW) {
                        let _ = window.close();
                    }
                });
            }
        }
        // On macOS the app outlives its window, like Electron and other apps of the Mac: a click on the Dock opens it
        // again. An iOS app never quits itself, its window goes only for a reload. An exit with a code, app.exit(),
        // still ends it
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        tauri::RunEvent::ExitRequested { code: None, api, .. } => {
            if app.try_state::<host::HostState>().is_some_and(|state| state.smoke.is_some()) {
                println!("__DASHQL_EXIT__ {}", serde_json::json!({ "exitRequested": null, "prevented": true }));
            }
            api.prevent_exit();
        }
        // The tests say why the app ends
        tauri::RunEvent::ExitRequested { code, .. }
            if app.try_state::<host::HostState>().is_some_and(|state| state.smoke.is_some()) =>
        {
            println!("__DASHQL_EXIT__ {}", serde_json::json!({ "exitRequested": code }));
        }
        // The page loads again in a new web view, `reload`
        tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::Destroyed, label, .. }
            if label == MAIN_WINDOW
                && app.try_state::<Window>().is_some_and(|window| window.reloading.swap(false, Ordering::SeqCst)) =>
        {
            if app.state::<host::HostState>().smoke.is_some() {
                println!(
                    "__DASHQL_EXIT__ {}",
                    serde_json::json!({ "window": label, "event": "Destroyed", "reload": true })
                );
            }
            reopen(app);
        }
        // iOS takes the app to the background soon after: the page writes its changes first
        #[cfg(target_os = "ios")]
        tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::Suspended, label, .. } if label == MAIN_WINDOW => {
            let state = app.state::<host::HostState>();
            let (flushes, print) = (state.flushes.clone(), state.smoke.is_some());
            std::thread::spawn(move || {
                system::with_background_time("flush", || flush::flush_for(&flushes, "suspend", print));
            });
        }
        tauri::RunEvent::WindowEvent {
            event: event @ (tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed),
            label,
            ..
        } if app.try_state::<host::HostState>().is_some_and(|state| state.smoke.is_some()) => {
            println!("__DASHQL_EXIT__ {}", serde_json::json!({ "window": label, "event": format!("{event:?}") }));
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => reopen(app),
        tauri::RunEvent::Exit => {
            // The harnesses and the commands of their agents end with the app
            #[cfg(desktop)]
            if let Some(agents) = app.try_state::<agent::Agents>() {
                agents.close();
            }
            if let Some(test) = app.try_state::<host::HostState>().as_ref().and_then(|state| state.smoke.as_ref()) {
                println!("__DASHQL_EXIT__ {{\"exit\":true}}");
                test.exiting();
            }
        }
        // The links that the system hands to the app, `dashql://` and the links of the hosted app
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        tauri::RunEvent::Opened { urls } => {
            let Some(state) = app.try_state::<host::HostState>() else { return };
            let mut queue = state.deep_links();
            for url in urls {
                if let Some(link) = deep_link::parse_deep_link(url.as_str()) {
                    queue.push(link);
                }
            }
            drop(queue);
            // The page takes the links once it starts
            reopen(app);
        }
        _ => {}
    });
}

/// Open the main window again after it closed: the Dock, a deep link, `reopen` of src/test_control.rs
pub fn reopen<R: Runtime>(app: &AppHandle<R>) {
    if app.get_webview_window(MAIN_WINDOW).is_some() {
        return;
    }
    let Some(window) = app.try_state::<Window>() else { return };
    if let Err(error) = window.open(app) {
        eprintln!("[dashql] can't open the window again: {error}");
    }
}

/// Follow the color scheme of the app in the window: its controls and its background while it loads. None follows
/// the system
pub fn set_color_scheme<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    theme: Option<tauri::Theme>,
) -> tauri::Result<()> {
    window.set_theme(theme)?;
    let dark = window.theme().map(|theme| theme == tauri::Theme::Dark).unwrap_or(false);
    window.set_background_color(Some(if dark { WINDOW_BACKGROUND_DARK } else { WINDOW_BACKGROUND_LIGHT }))
}

/// Initialize WebKit before the first web view. WebKit's removal of a data store answers on its main run loop, and
/// segfaults (KERN_INVALID_ADDRESS in WTF::RunLoop::dispatch on WebsiteDataStoreIO) while that run loop doesn't exist,
/// before WebKit is initialized. A process pool initializes it
fn initialize_webkit() {
    #[cfg(target_vendor = "apple")]
    {
        use objc2::rc::Retained;
        use objc2::runtime::AnyObject;
        // SAFETY: WKProcessPool's +new has no arguments and returns a retained object, run on the main thread
        let pool: Option<Retained<AnyObject>> = unsafe { objc2::msg_send![objc2::class!(WKProcessPool), new] };
        drop(pool);
    }
}

/// The window of the app and how it loads
#[derive(Clone)]
struct Window {
    origins: Vec<String>,
    start_url: String,
    smoke_test: bool,
    test_control: bool,
    /// The main window goes for a reload and opens again, `reload`
    reloading: Arc<AtomicBool>,
}

impl Window {
    fn on_test_store(&self) -> bool {
        self.smoke_test || self.test_control
    }

    /// Open the window on `about:blank`, hook the trust of its web view, then load the app
    fn open<R: Runtime>(&self, app: &AppHandle<R>) -> Result<(), Box<dyn std::error::Error>> {
        let navigation_origins = self.origins.clone();
        let mut window = WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::External("about:blank".parse()?))
            .on_navigation(move |url| may_navigate(url, &navigation_origins))
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            // The page takes file drops with HTML5 drag and drop (the dropzone of the app), Tauri's own handler
            // would swallow them for its `DragDropEvent`s, which nothing here listens to
            .disable_drag_drop_handler()
            .initialization_script(bridge_script());
        #[cfg(desktop)]
        {
            window = window
                .title(edition::Edition::current().name())
                .inner_size(1500.0, 900.0)
                .background_color(WINDOW_BACKGROUND_LIGHT)
                // The page saves files with a link of a blob (`downloadFile` of dashql-react). Without a handler wry
                // cancels every download, with it the user picks where the file goes. iOS has no such panel yet.
                .on_download(|_, event| match event {
                    tauri::webview::DownloadEvent::Requested { destination, .. } => {
                        match dialogs::pick_download_destination(destination) {
                            Some(path) => {
                                *destination = path;
                                true
                            }
                            None => false,
                        }
                    }
                    tauri::webview::DownloadEvent::Finished { url, success, .. } => {
                        if !success {
                            eprintln!("[dashql] the download of {url} failed");
                        }
                        true
                    }
                    _ => true,
                });
        }
        #[cfg(target_os = "macos")]
        {
            window = window.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true).traffic_light_position(
                tauri::LogicalPosition::new(traffic_lights::POSITION.0, traffic_lights::POSITION.1),
            );
        }
        // Not `incognito`: WebKit's non-persistent store fails OPFS with "The operation failed for an unknown
        // transient reason (e.g. out of memory)", and the storage of the app can't migrate
        if self.on_test_store() {
            window = window.data_store_identifier(TEST_STORE);
        }
        if self.on_test_store() {
            window = window.initialization_script(smoke::script(server::origin()));
        }
        let print_loads = self.test_control;
        window = window.on_page_load(move |window, payload| {
            let event = match payload.event() {
                tauri::webview::PageLoadEvent::Started => {
                    // A new page listens again, the old one is gone
                    window.state::<host::HostState>().deep_links().detach();
                    #[cfg(desktop)]
                    window.state::<agent::Agents>().detach();
                    "started"
                }
                tauri::webview::PageLoadEvent::Finished => "finished",
            };
            if print_loads {
                println!("__DASHQL_PAGE__ {}", serde_json::json!({ "event": event, "url": payload.url().as_str() }));
            }
        });
        let window = window.build()?;
        app.state::<host::HostState>().flushes.opened();

        let navigate = window.clone();
        let (report_hook, start_url) = (self.on_test_store(), self.start_url.clone());
        window.with_webview(move |webview| {
            #[cfg(target_vendor = "apple")]
            // SAFETY: wry's PlatformWebview::inner is the WKWebView, and with_webview runs on the main thread
            match unsafe { trust::install(webview.inner()) } {
                Ok(installed) => {
                    if report_hook {
                        println!("__DASHQL_TRUST__ {{\"hooked\":{:?}}}", installed.delegate_class);
                    }
                }
                Err(error) => {
                    fail_running(navigate.app_handle(), &format!("DashQL can't pin its certificate: {error}"), 1);
                    return;
                }
            }
            // `alert`, `confirm` and `prompt` of the page, src/js_dialogs.rs
            #[cfg(target_vendor = "apple")]
            // SAFETY: as above
            match unsafe { js_dialogs::install(webview.inner()) } {
                Ok(installed) if report_hook => println!("__DASHQL_DIALOGS__ {}", serde_json::json!(installed.added)),
                Ok(_) => {}
                Err(error) => eprintln!("[dashql] the page can't show dialogs: {error}"),
            }
            // The page under the status bar and the home indicator of a phone, src/system.rs
            #[cfg(target_vendor = "apple")]
            // SAFETY: as above
            unsafe {
                system::fill_screen(webview.inner())
            };
            let _ = webview;
            let loaded = start_url
                .parse()
                .map_err(|error| format!("{error}"))
                .and_then(|url| navigate.navigate(url).map_err(|error| error.to_string()));
            if let Err(error) = loaded {
                fail_running(navigate.app_handle(), &format!("DashQL can't load {start_url}: {error}"), 1);
            }
        })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Options, String> {
        Options::parse(args.iter().map(|s| s.to_string()))
    }

    #[test]
    fn parses_the_arguments() {
        let options = parse(&["--renderer=/a/b", "--smoke-test", "-psn_0_123"]).unwrap();
        assert_eq!(options.renderer, Some(PathBuf::from("/a/b")));
        assert!(options.smoke_test);
        assert!(!options.test_control);
        assert!(parse(&[]).unwrap().renderer.is_none());
    }

    #[test]
    fn test_switches_need_a_test_build() {
        let pin = "ab".repeat(32);
        let result = parse(&[&format!("--test-pin={pin}")]);
        if cfg!(feature = "test_switches") {
            assert_eq!(result.unwrap().test_pin, Some([0xab; 32]));
        } else {
            assert!(result.is_err());
        }
        assert_eq!(parse(&["--test-control"]).is_ok(), cfg!(feature = "test_switches"));
        let data_dir = parse(&["--test-data-dir=/tmp/d"]);
        if cfg!(feature = "test_switches") {
            assert_eq!(data_dir.unwrap().test_data_dir, Some(PathBuf::from("/tmp/d")));
        } else {
            assert!(data_dir.is_err());
        }
        assert_eq!(parse(&["--dev-server=http://localhost:9002"]).is_ok(), cfg!(feature = "dev_origin"));
    }

    #[test]
    fn parses_hashes() {
        assert_eq!(parse_sha256(&"00".repeat(32)), Ok([0; 32]));
        assert!(parse_sha256("00").is_err());
        assert!(parse_sha256(&"zz".repeat(32)).is_err());
    }

    #[test]
    fn navigates_only_on_the_origins_of_the_app() {
        let origins = vec![server::origin().to_string()];
        let may = |url: &str| may_navigate(&url.parse().unwrap(), &origins);
        assert!(may("about:blank"));
        assert!(may("https://127.0.0.1:47823/"));
        assert!(may("https://127.0.0.1:47823/index.html#/x"));
        assert!(!may("https://127.0.0.1:47824/"));
        assert!(!may("https://localhost:47823/"));
        assert!(!may("http://127.0.0.1:47823/"));
        assert!(!may("https://dashql.app/"));
        assert!(!may("about:srcdoc"));
    }
}
