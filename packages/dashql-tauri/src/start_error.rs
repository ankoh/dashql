//! Why the app can't start, on iOS. An iOS app must not quit itself, so it shows the reason in a window of its own
//! instead of the page (docs/wip/tauri_migration.md, phase 0 and 5). macOS prints it and exits, `fail_start` of
//! src/lib.rs. A port bind failure also shows a native alert on macOS before exiting.
//!
//! The window loads a data URL, so nothing of the app loads: it needs neither the server nor the trust hook, and it
//! navigates nowhere else.

use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

/// The label of the window with the reason
pub const ERROR_WINDOW: &str = "start-error";

/// Why the fixed port could not be bound, with recovery advice only for a collision
pub fn port_bind_message(edition: crate::edition::Edition, error: &std::io::Error) -> String {
    let (name, port) = (edition.name(), edition.port());
    if error.kind() == std::io::ErrorKind::AddrInUse {
        format!(
            "{name} can't start: another app is using 127.0.0.1:{port} ({error}). \
             Quit the other app, including {name} in the iOS Simulator if it is running, then start {name} again. \
             The port cannot change because it identifies your stored data."
        )
    } else {
        format!("{name} can't start: couldn't bind 127.0.0.1:{port}: {error}")
    }
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// The title of the page, the messages of src/lib.rs start with it
const TITLE: &str = "DashQL can't start";

/// The page that says why, as a data URL
pub fn page_url(message: &str) -> String {
    let message = message.strip_prefix(TITLE).map_or(message, |rest| rest.trim_start_matches([':', ' ']));
    let html = format!(
        "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width,initial-scale=1\">\
         <body style=\"font:17px -apple-system,sans-serif;margin:4em 1.5em;color:#24292f;background:#f6f8fa\">\
         <h1 style=\"font-size:22px\">{}</h1><p>{}</p></body>",
        TITLE,
        escape(message)
    );
    format!("data:text/html;charset=utf-8,{}", utf8_percent_encode(&html, NON_ALPHANUMERIC))
}

/// Show the reason in place of the page: the main window goes, the window of the reason opens
pub fn show<R: Runtime>(app: &AppHandle<R>, message: &str) {
    if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) {
        let _ = window.destroy();
    }
    if app.get_webview_window(ERROR_WINDOW).is_some() {
        return;
    }
    let url = page_url(message);
    let parsed = match url.parse() {
        Ok(parsed) => parsed,
        Err(error) => {
            eprintln!("[dashql] can't show why the start failed: {error}");
            return;
        }
    };
    let only = url.clone();
    let opened = WebviewWindowBuilder::new(app, ERROR_WINDOW, WebviewUrl::External(parsed))
        .on_navigation(move |target| target.as_str() == only)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build();
    if let Err(error) = opened {
        eprintln!("[dashql] can't show why the start failed: {error}");
    }
}

/// A start that failed before the app was built: an app with only the window of the reason. UIKit runs it until the
/// user leaves it
pub fn run(message: &str) -> ! {
    let message = message.to_string();
    let built = tauri::Builder::default()
        .setup(move |app| {
            show(app.handle(), &message);
            Ok(())
        })
        .build(crate::context());
    match built {
        Ok(app) => app.run(|_, _| {}),
        Err(error) => eprintln!("[dashql] {error}"),
    }
    std::process::exit(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_collision_names_the_edition_and_simulator() {
        let error = std::io::Error::from(std::io::ErrorKind::AddrInUse);
        for edition in [crate::edition::Edition::Regular, crate::edition::Edition::Dev] {
            let message = port_bind_message(edition, &error);
            assert!(message.starts_with(&format!("{} can't start:", edition.name())));
            assert!(message.contains(&format!("127.0.0.1:{}", edition.port())));
            assert!(message.contains("another app"));
            assert!(message.contains("iOS Simulator"));
            assert!(message.contains("stored data"));
        }
    }

    #[test]
    fn other_bind_errors_are_not_reported_as_collisions() {
        let error = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "permission denied");
        let message = port_bind_message(crate::edition::Edition::Regular, &error);
        assert!(message.contains("couldn't bind 127.0.0.1:47823: permission denied"));
        assert!(!message.contains("another app"));
        assert!(!message.contains("Quit"));
    }

    #[test]
    fn the_page_escapes_the_message() {
        let url = page_url("port <47823> & \"more\"");
        assert!(url.starts_with("data:text/html;charset=utf-8,"));
        let html = percent_encoding::percent_decode_str(&url["data:text/html;charset=utf-8,".len()..])
            .decode_utf8()
            .unwrap()
            .into_owned();
        assert!(html.contains("port &lt;47823&gt; &amp; &quot;more&quot;"));
        assert!(!html.contains("<47823>"));
    }

    #[test]
    fn the_title_is_not_repeated() {
        let url = page_url("DashQL can't start: the port is taken");
        let html = percent_encoding::percent_decode_str(&url["data:text/html;charset=utf-8,".len()..])
            .decode_utf8()
            .unwrap()
            .into_owned();
        assert_eq!(html.matches("DashQL can't start").count(), 1);
        assert!(html.contains("<p>the port is taken</p>"));
    }
}
