//! The updates of the app from end to end (src/updates.rs): the page asks the host through `dashqlHost.updates`, the
//! host reads the feed of a channel, downloads the archive, checks its minisign signature and swaps a bundle. The test
//! serves its own feed over plain HTTP, signs with a key of its own and lets the update replace a bundle of its own,
//! `--test-update-*` of src/lib.rs. The app doesn't restart in the test.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

#[path = "support/app.rs"]
mod app;
use app::{App, STARTUP};

/// A key of the test, made and used by the signing of the releases (signing/lib.rs)
struct Key {
    public: String,
    secret: String,
}

impl Key {
    fn generate() -> Key {
        let (public, secret) = update_signing::generate("the password").expect("a key");
        Key { public, secret }
    }

    fn sign(&self, bytes: &[u8]) -> String {
        update_signing::sign(&self.secret, "the password", "DashQL.app.tar.gz", bytes).expect("a signature")
    }
}

/// Serve the files of `root` over HTTP, a new read for every request
fn serve(root: PathBuf) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    let port = listener.local_addr().expect("its address").port();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut reader = BufReader::new(stream.try_clone().expect("the stream"));
            let mut request = String::new();
            let _ = reader.read_line(&mut request);
            // The headers, up to the empty line
            let mut line = String::new();
            while reader.read_line(&mut line).is_ok_and(|read| read > 2) {
                line.clear();
            }
            let path = request.split(' ').nth(1).unwrap_or("/").trim_start_matches('/').to_string();
            let (status, body) = match std::fs::read(root.join(&path)) {
                Ok(body) => ("200 OK", body),
                Err(_) => ("404 Not Found", Vec::new()),
            };
            let head = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(head.as_bytes()).and_then(|_| stream.write_all(&body));
        }
    });
    port
}

/// A bundle with an executable that says which version it is
fn bundle(at: &Path, version: &str) {
    let macos = at.join("DashQL.app/Contents/MacOS");
    std::fs::create_dir_all(&macos).expect("the bundle");
    std::fs::write(macos.join("DashQL"), format!("#!/bin/sh\necho {version}\n")).expect("the executable");
}

/// The feed of a channel: one version, the universal bundle (scripts/package_macos.sh)
fn feed(root: &Path, channel: &str, version: &str, url: &str, signature: &str) {
    let folder = root.join(format!("channels/{channel}/macos"));
    std::fs::create_dir_all(&folder).expect("the feed folder");
    let manifest =
        json!({ "version": version, "platforms": { "darwin-universal": { "url": url, "signature": signature } } });
    std::fs::write(folder.join("latest.json"), manifest.to_string()).expect("the feed");
}

/// Run the body of an async function in the page
fn eval(app: &mut App, script: &str) -> Value {
    app.send(&format!("eval {script}"));
    app.wait_for("__DASHQL_EVAL__", Duration::from_secs(60), |_| true)
}

#[test]
fn an_update_from_the_feed_of_a_channel_replaces_the_bundle() {
    let scratch =
        PathBuf::from(std::env::var("TEST_TMPDIR").unwrap_or_else(|_| std::env::temp_dir().display().to_string()))
            .join("updates");
    let _ = std::fs::remove_dir_all(&scratch);
    let (www, installed, staged) = (scratch.join("www"), scratch.join("installed"), scratch.join("staged"));
    std::fs::create_dir_all(&www).expect("the feed root");

    // The bundle that runs, and the archive of the update as the bundler of Tauri makes it
    bundle(&installed, "old");
    bundle(&staged, "99.0.0");
    let archive = www.join("DashQL.app.tar.gz");
    let tar = std::process::Command::new("/usr/bin/tar")
        .env("COPYFILE_DISABLE", "1")
        .arg("-czf")
        .arg(&archive)
        .arg("-C")
        .arg(&staged)
        .arg("DashQL.app")
        .status()
        .expect("tar");
    assert!(tar.success());
    let bytes = std::fs::read(&archive).expect("the archive");

    let key = Key::generate();
    let port = serve(www.clone());
    let url = format!("http://127.0.0.1:{port}/DashQL.app.tar.gz");
    // stable offers no newer version; latest offers one, first with the signature of other bytes
    feed(&www, "stable", "0.0.0", &url, &key.sign(&bytes));
    feed(&www, "latest", "99.0.0", &url, &key.sign(b"other bytes"));

    let executable = installed.join("DashQL.app/Contents/MacOS/DashQL");
    let mut app = App::start(&[
        format!("--test-update-feed=http://127.0.0.1:{port}"),
        format!("--test-update-pubkey={}", key.public),
        format!("--test-update-executable={}", executable.display()),
    ]);
    let startup = app.wait_for("__DASHQL_STARTUP__", STARTUP, |v| v.get("passed").is_some());
    assert_eq!(startup["passed"], Value::Bool(true), "the page didn't start: {startup}");

    // The page checks once it starts, as with Electron; the test listens beside it
    let listen = "globalThis.__seen = []; dashqlHost.updates.onStatus(s => __seen.push(s.status)); return 1";
    assert_eq!(eval(&mut app, listen), 1);
    let stable = eval(&mut app, "return await dashqlHost.updates.check('stable')");
    assert_eq!(stable["status"], "up-to-date", "{stable}");
    assert_eq!(stable["channel"], "stable");

    let latest = eval(&mut app, "return await dashqlHost.updates.check('latest')");
    assert_eq!(latest, json!({ "status": "available", "channel": "latest", "version": "99.0.0" }));
    // A wrong signature fails the download and installs nothing
    let refused = eval(
        &mut app,
        "try { await dashqlHost.updates.download('latest'); return 'downloaded' } catch (e) { return String(e) }",
    );
    assert!(refused.as_str().is_some_and(|error| error.to_lowercase().contains("signature")), "{refused}");
    assert_eq!(eval(&mut app, "return (await dashqlHost.updates.getStatus()).status"), "error");
    let refused =
        eval(&mut app, "try { await dashqlHost.updates.install(); return 'installed' } catch (e) { return String(e) }");
    assert!(refused.as_str().is_some_and(|error| error.contains("No downloaded update is ready")), "{refused}");

    // With the right signature it downloads; the page heard of the progress
    feed(&www, "latest", "99.0.0", &url, &key.sign(&bytes));
    assert_eq!(eval(&mut app, "await dashqlHost.updates.download('latest'); return 1"), 1);
    let status = eval(&mut app, "return await dashqlHost.updates.getStatus()");
    assert_eq!(status, json!({ "status": "downloaded", "channel": "latest", "version": "99.0.0" }));
    let seen = eval(&mut app, "return __seen");
    for expected in ["checking", "up-to-date", "available", "error", "downloading", "downloaded"] {
        assert!(seen.as_array().is_some_and(|seen| seen.contains(&json!(expected))), "no {expected} in {seen}");
    }

    // The install writes the changes of the page first, then swaps the bundle
    app.send("eval dashqlHost.updates.install(); return 1");
    let flush = app.wait_for("__DASHQL_FLUSH__", Duration::from_secs(20), |v| v["reason"] == "update");
    assert_eq!(flush["outcome"], "answered", "{flush}");
    let update = app.wait_for("__DASHQL_UPDATE__", Duration::from_secs(30), |_| true);
    assert_eq!(update, json!({ "installed": true, "restarts": false }));
    let executable = std::fs::read_to_string(&executable).expect("the new executable");
    assert!(executable.contains("99.0.0"), "the bundle wasn't replaced: {executable}");
    app.quit();
}
