//! The build script of the Tauri host: the ACL of the one command `host` (docs/wip/tauri_migration.md).
//!
//! `tauri_build` is written for Cargo. It reads a `Cargo.toml` from the working directory, writes schemas and
//! permission files next to it, and finds the target folder by an ancestor of `OUT_DIR` that is called `build`.
//! Under Bazel none of that holds, and the package folder must not be written. So the script runs `tauri_build` in
//! a scratch package inside `OUT_DIR` and copies the ACL it produced to `OUT_DIR`, where `generate_context!` reads
//! it. Every error of `tauri_build` fails the build, and so does an ACL without `allow-host`: an empty ACL once
//! compiled and was cached remotely (5ddad9274), and then no command was allowed at run time.

use std::path::{Path, PathBuf};

fn main() {
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let config = manifest_dir.join("tauri.conf.json");
    println!("cargo:rerun-if-changed={}", config.display());

    let scratch = out_dir.join("tauri-build");
    let scratch_out = scratch.join("target/release/build/dashql-tauri/out");
    std::fs::create_dir_all(&scratch_out).expect("create the scratch package");
    std::fs::copy(&config, scratch.join("tauri.conf.json")).expect("copy tauri.conf.json");
    // The features of tauri that the configuration needs, `tauri_build` checks them against this manifest
    std::fs::write(
        scratch.join("Cargo.toml"),
        "[package]\nname = \"dashql-tauri\"\nversion = \"0.0.0\"\nedition = \"2021\"\n\n\
         [dependencies]\ntauri = { version = \"2\", features = [\"custom-protocol\"] }\n",
    )
    .expect("write the scratch Cargo.toml");
    // The frontend is a stub, the app serves itself (docs/design/tauri_origin.md)
    copy_dir(&manifest_dir.join("frontend_stub"), &scratch.join("frontend_stub"));

    std::env::set_current_dir(&scratch).expect("enter the scratch package");
    // SAFETY: the build script is single-threaded here
    unsafe { std::env::set_var("OUT_DIR", &scratch_out) };
    // Cargo passes the `cargo:dev` of tauri's build script, Bazel doesn't. The app is built with `custom-protocol`,
    // which is tauri's production mode
    if std::env::var_os("DEP_TAURI_DEV").is_none() {
        // SAFETY: as above
        unsafe { std::env::set_var("DEP_TAURI_DEV", "false") };
    }
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["host"]))
            // No capability files: the one capability is added at run time (src/lib.rs)
            .capabilities_path_pattern("./no-capabilities/*.json"),
    )
    .expect("tauri_build failed");
    // SAFETY: as above
    unsafe { std::env::set_var("OUT_DIR", &out_dir) };

    for name in ["acl-manifests.json", "capabilities.json"] {
        let source = scratch_out.join(name);
        if source.exists() {
            std::fs::copy(&source, out_dir.join(name)).unwrap_or_else(|e| panic!("copy {name}: {e}"));
        }
    }
    check_acl(&out_dir.join("acl-manifests.json"));
}

/// Fail unless the ACL has the app's manifest with the permission `allow-host` for the command `host`
fn check_acl(path: &Path) {
    let text = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("the ACL {} is missing: {e}", path.display()));
    let acl: serde_json::Value = serde_json::from_str(&text).expect("the ACL is no JSON");
    let allowed = acl
        .get("__app-acl__")
        .and_then(|app| app.get("permissions"))
        .and_then(|permissions| permissions.get("allow-host"))
        .and_then(|permission| permission.pointer("/commands/allow"))
        .and_then(|allow| allow.as_array())
        .is_some_and(|commands| commands.iter().any(|c| c == "host"));
    assert!(allowed, "the ACL {} has no permission allow-host for the command host:\n{text}", path.display());
}

fn copy_dir(source: &Path, target: &Path) {
    std::fs::create_dir_all(target).expect("create a folder");
    for entry in std::fs::read_dir(source).unwrap_or_else(|e| panic!("read {}: {e}", source.display())) {
        let entry = entry.expect("read a folder entry");
        let path = entry.path();
        if path.is_dir() {
            copy_dir(&path, &target.join(entry.file_name()));
        } else {
            std::fs::copy(&path, target.join(entry.file_name())).expect("copy a file");
        }
    }
}
