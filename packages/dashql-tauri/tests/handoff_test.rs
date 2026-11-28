//! The handoff from the Electron app in the real app (docs/wip/tauri_migration.md, phase 3). A first run fills the
//! OPFS of the test store and reads every file of it. The test writes them into `<data>/handoff/` as the Electron app
//! does (packages/dashql-native/src/handoff.ts): the files, a file larger than a chunk of 16 MiB, `complete.json`
//! last. A second run starts on a new store, imports the folder before the migrations, and has every file with the same
//! bytes; the host keeps the folder as `handoff-imported/`. The Squirrel swap between the two apps needs signed builds
//! and is not part of it.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{json, Value};
use sha2::Digest as _;

#[path = "support/app.rs"]
mod app;
use app::{App, STARTUP};

/// Every file of the OPFS root but the databases of the window, with its SHA-256 and, below 1 MiB, its bytes
const LIST_OPFS: &str = "const out = []; \
    const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join(''); \
    const walk = async (dir, prefix) => { \
        for await (const [name, handle] of dir.entries()) { \
            const path = prefix + name; \
            if (path === 'instances' || path === 'tests') continue; \
            if (handle.kind === 'directory') { await walk(handle, path + '/'); continue; } \
            const file = await handle.getFile(); \
            const bytes = new Uint8Array(await file.arrayBuffer()); \
            let base64 = null; \
            if (bytes.length < (1 << 20)) { \
                let text = ''; \
                for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192)); \
                base64 = btoa(text); \
            } \
            out.push({ path, size: file.size, sha256: hex(await crypto.subtle.digest('SHA-256', bytes)), base64 }); \
        } \
    }; \
    await walk(await navigator.storage.getDirectory(), ''); \
    return out;";

/// The page says it's ready, polled with `eval`
fn wait_until_ready(app: &mut App) {
    let startup = app.wait_for("__DASHQL_STARTUP__", STARTUP, |v| v.get("passed").is_some());
    assert_eq!(startup["passed"], Value::Bool(true), "the page didn't start: {startup}");
    let deadline = Instant::now() + STARTUP;
    while Instant::now() < deadline {
        app.send("eval return globalThis.__DASHQL_STARTUP__?.status ?? null");
        if app.wait_for("__DASHQL_EVAL__", Duration::from_secs(10), |_| true) == "ready" {
            return;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    panic!("the page didn't get ready");
}

/// The files of the OPFS of the running app by path
fn list_opfs(app: &mut App) -> BTreeMap<String, Value> {
    app.send(&format!("eval {LIST_OPFS}"));
    let files = app.wait_for("__DASHQL_EVAL__", Duration::from_secs(60), |_| true);
    let files = files.as_array().unwrap_or_else(|| panic!("the page didn't list its files: {files}"));
    files.iter().map(|file| (file["path"].as_str().unwrap().to_string(), file.clone())).collect()
}

fn sha256(bytes: &[u8]) -> String {
    sha2::Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Write a file of the handoff below the folder, as the Electron host does
fn write_handoff_file(folder: &Path, path: &str, bytes: &[u8]) {
    let target = folder.join(path);
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(target, bytes).unwrap();
}

#[test]
fn the_second_start_has_the_files_of_the_handoff() {
    let data_dir: PathBuf = std::env::temp_dir().join(format!("dashql-handoff-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&data_dir);
    std::fs::create_dir_all(&data_dir).unwrap();
    let data_arg = format!("--test-data-dir={}", data_dir.display());

    // The storage of a first run
    let mut first = App::start(&[data_arg.clone()]);
    wait_until_ready(&mut first);
    let stored = list_opfs(&mut first);
    first.quit();
    println!("stored: {:?}", stored.iter().map(|(path, file)| (path, &file["size"])).collect::<Vec<_>>());
    let manifest = stored.get("dashql-manifest.json").expect("the first run wrote its manifest");

    // The handoff of that storage, with a file of several chunks
    let folder = data_dir.join("handoff");
    let mut files = Vec::new();
    for (path, file) in &stored {
        let base64 = file["base64"].as_str().unwrap_or_else(|| panic!("{path} is too large for the listing"));
        let bytes = base64::engine::general_purpose::STANDARD.decode(base64).unwrap();
        write_handoff_file(&folder, path, &bytes);
        files.push(json!({ "path": path, "size": bytes.len() }));
    }
    let large: Vec<u8> = (0..(20u32 << 20)).map(|i| (i.wrapping_mul(2654435761) >> 24) as u8).collect();
    write_handoff_file(&folder, "clouds/handoff-test.bin", &large);
    files.push(json!({ "path": "clouds/handoff-test.bin", "size": large.len() }));
    let manifest_bytes =
        base64::engine::general_purpose::STANDARD.decode(manifest["base64"].as_str().unwrap()).unwrap();
    let manifest_json: Value = serde_json::from_slice(&manifest_bytes).unwrap();
    let marker = json!({
        "format": 1,
        "appVersion": "0.0.0-handoff-test",
        "storageVersion": manifest_json["storageVersion"],
        "files": files,
    });
    std::fs::write(folder.join("complete.json"), marker.to_string()).unwrap();

    // A second run on a new store imports it
    let mut second = App::start(&[data_arg]);
    wait_until_ready(&mut second);
    let imported = list_opfs(&mut second);
    second.quit();
    println!("imported: {:?}", imported.iter().map(|(path, file)| (path, &file["size"])).collect::<Vec<_>>());

    for (path, file) in &stored {
        let copy = imported.get(path).unwrap_or_else(|| panic!("the import has no {path}"));
        assert_eq!(copy["sha256"], file["sha256"], "{path} differs after the import");
    }
    let copy = imported.get("clouds/handoff-test.bin").expect("the import has the large file");
    assert_eq!(copy["size"], json!(large.len()));
    assert_eq!(copy["sha256"], json!(sha256(&large)));
    assert!(!folder.exists(), "the host didn't finish the handoff");
    assert!(data_dir.join("handoff-imported/complete.json").is_file());
    let _ = std::fs::remove_dir_all(&data_dir);
}
