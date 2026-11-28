//! The handoff of the storage root from the Electron app to the Tauri app (docs/wip/tauri_migration.md, phase 3).
//!
//! Electron keeps the storage root in the origin private file system of Chromium, which WebKit can't read. Before the
//! Electron app installs the Tauri app, its page copies the files of the root into the handoff folder of the host
//! (`<appData>/DashQL/handoff/`) and writes the marker `complete.json` last, which lists them. The first start of the
//! Tauri app copies them into its own root if that has no manifest yet, the manifest last, and the host renames the
//! folder. The platform moves the bytes; which files go, the marker and whether to import are decided here.

use serde::{Deserialize, Serialize};

use crate::workbook_format::data::STORAGE_VERSION;
use crate::workbook_format::results::RESULTS_FOLDER;
use crate::workbook_format::storage_migration::MANIFEST_FILE;

/// The version of the marker that this module writes and reads
pub const HANDOFF_FORMAT: i64 = 1;

/// The top-level folders of the root that stay behind: the databases of the windows (the next start makes its own),
/// transient exports, the files of the browser tests and the logs of the Hyper processes of earlier versions
const LEFT_BEHIND: [&str; 4] = ["instances", "exports", "tests", "logs"];
/// The folder of the workbooks, the stored results below `workbooks/<id>/results/` stay behind: a script without its
/// file runs again (docs/design/workbook_results.md), and copying them could make the handoff take long
const WORKBOOKS_FOLDER: &str = "workbooks";
/// The prefix of the instance folders of earlier versions in the root, `dashql-workbook-<uuid>/`
const LEGACY_INSTANCE_PREFIX: &str = "dashql-workbook-";
/// The suffix of the swap file that Chromium writes a file into before it moves it over the file
const SWAP_FILE_SUFFIX: &str = ".crswap";

/// A file of the storage root, by its path below the root, `/` separated
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffFile {
    /// The path of the file below the root
    pub path: String,
    /// The size of the file in bytes
    pub size: u64,
}

/// The marker of a complete handoff, `complete.json`: what the files are and where they come from
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffMarker {
    /// The version of the marker, `HANDOFF_FORMAT`
    pub format: i64,
    /// The version of the app that wrote the handoff
    pub app_version: String,
    /// The storage version of the manifest of the handoff, None without a manifest
    pub storage_version: Option<i64>,
    /// The files of the handoff
    pub files: Vec<HandoffFile>,
}

/// What the Electron app copies into the handoff folder
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HandoffExport {
    /// The files to copy, by their paths below the root
    pub files: Vec<HandoffFile>,
    /// The marker to write after the files, `complete.json`
    pub marker: String,
}

/// What the Tauri app copies from the handoff folder into its root
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HandoffImport {
    /// The files in the order of their copy: the manifest last, a root without it imports again at the next start
    pub files: Vec<HandoffFile>,
    /// The version of the app that wrote the handoff
    pub app_version: String,
}

/// Is a path of the root safe to copy: relative, without empty, `.` or `..` names and without a backslash?
fn is_safe_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains('\\')
        && !path.contains('\0')
        && path.split('/').all(|name| !name.is_empty() && name != "." && name != "..")
}

/// Does a file of the root go with the handoff?
pub fn handoff_carries(path: &str) -> bool {
    if !is_safe_path(path) {
        return false;
    }
    let mut names = path.split('/');
    let first = names.next().unwrap_or_default();
    let is_top_level_file = !path.contains('/');
    if !is_top_level_file && (LEFT_BEHIND.contains(&first) || first.starts_with(LEGACY_INSTANCE_PREFIX)) {
        return false;
    }
    if first == WORKBOOKS_FOLDER && names.nth(1) == Some(RESULTS_FOLDER) && path.matches('/').count() > 2 {
        return false;
    }
    !path.ends_with(SWAP_FILE_SUFFIX)
}

/// The storage version of a manifest, None if it has none
fn storage_version_of(manifest: &str) -> Result<Option<i64>, String> {
    let value: serde_json::Value =
        serde_json::from_str(manifest).map_err(|error| format!("The manifest of the handoff is not JSON: {error}"))?;
    Ok(value.get("storageVersion").and_then(serde_json::Value::as_i64))
}

/// The files of the root that the Electron app hands off, and the marker it writes after them. `manifest` is the text
/// of the manifest of the root, None without one.
pub fn plan_handoff_export(
    files: Vec<HandoffFile>,
    manifest: Option<&str>,
    app_version: &str,
) -> Result<HandoffExport, String> {
    let storage_version = manifest.map(storage_version_of).transpose()?.flatten();
    let mut files: Vec<HandoffFile> = files.into_iter().filter(|file| handoff_carries(&file.path)).collect();
    files.sort_by(|left, right| left.path.cmp(&right.path));
    files.dedup_by(|left, right| left.path == right.path);
    let marker = HandoffMarker {
        format: HANDOFF_FORMAT,
        app_version: app_version.to_string(),
        storage_version,
        files: files.clone(),
    };
    let marker = serde_json::to_string_pretty(&marker).map_err(|error| error.to_string())?;
    Ok(HandoffExport { files, marker })
}

/// Whether the Tauri app imports a handoff, and which files. `marker` is the text of `complete.json`, None without a
/// complete handoff; `has_manifest` whether the root of the app has a manifest. A root with a manifest is the app's
/// own and imports nothing. A marker that can't be read, of a newer format or of a newer storage is refused.
pub fn plan_handoff_import(marker: Option<&str>, has_manifest: bool) -> Result<Option<HandoffImport>, String> {
    let Some(marker) = marker else { return Ok(None) };
    if has_manifest {
        return Ok(None);
    }
    let marker: HandoffMarker =
        serde_json::from_str(marker).map_err(|error| format!("The marker of the handoff can't be read: {error}"))?;
    if marker.format > HANDOFF_FORMAT {
        return Err(format!("The handoff has the format {}, this app reads up to {HANDOFF_FORMAT}", marker.format));
    }
    if let Some(version) = marker.storage_version.filter(|version| *version > STORAGE_VERSION) {
        return Err(format!(
            "The handoff of DashQL {} has the storage version {version}, this app reads up to {STORAGE_VERSION}",
            marker.app_version
        ));
    }
    if let Some(file) = marker.files.iter().find(|file| !handoff_carries(&file.path)) {
        return Err(format!("The handoff lists the file {:?}, which it doesn't carry", file.path));
    }
    let mut files = marker.files;
    files.sort_by(|left, right| left.path.cmp(&right.path));
    files.dedup_by(|left, right| left.path == right.path);
    // The manifest last: until it is written the root has none and the next start imports again
    files.sort_by_key(|file| file.path == MANIFEST_FILE);
    Ok(Some(HandoffImport { files, app_version: marker.app_version }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(path: &str, size: u64) -> HandoffFile {
        HandoffFile { path: path.into(), size }
    }

    fn paths(files: &[HandoffFile]) -> Vec<&str> {
        files.iter().map(|file| file.path.as_str()).collect()
    }

    #[test]
    fn carries_the_stored_files_and_leaves_the_windows_and_the_results_behind() {
        for path in [
            "dashql-manifest.json",
            "workbooktree/dashql-folder.json",
            "workbooks/a/scripts/q.sql",
            "workbooks/a/data/attachment.csv",
            // A file named like the folder of the results is a file of its own
            "workbooks/a/results",
            "connections/c/dashql-catalog-relations.sql",
            "clouds/local.hyper",
            "shell/salesforce-login-history.json",
            // A file of the root named like a folder that stays behind is a file of its own
            "instances",
        ] {
            assert!(handoff_carries(path), "{path}");
        }
        for path in [
            "instances/i/compute.hyper",
            "exports/e/t.parquet",
            "tests/x.json",
            "logs/1/hyperd.log",
            "dashql-workbook-0b7e/compute.hyper",
            "workbooks/a/results/q.1.2.parquet",
            "workbooks/a/results/0b7e.transient.parquet",
            "workbooks/a/scripts/q.sql.crswap",
            "",
            "/etc/passwd",
            "workbooks/../x",
            "workbooks//x",
            "./x",
            "a\\b",
        ] {
            assert!(!handoff_carries(path), "{path}");
        }
    }

    #[test]
    fn the_export_lists_the_files_it_carries_in_its_marker() {
        let export = plan_handoff_export(
            vec![
                file("workbooks/a/dashql-workbook.json", 10),
                file("instances/i/user.hyper", 99),
                file("dashql-manifest.json", 5),
                file("workbooks/a/dashql-workbook.json", 10),
            ],
            Some(r#"{"storageVersion": 10}"#),
            "1.2.3",
        )
        .unwrap();
        assert_eq!(paths(&export.files), ["dashql-manifest.json", "workbooks/a/dashql-workbook.json"]);
        let marker: HandoffMarker = serde_json::from_str(&export.marker).unwrap();
        assert_eq!(
            marker,
            HandoffMarker {
                format: HANDOFF_FORMAT,
                app_version: "1.2.3".into(),
                storage_version: Some(10),
                files: export.files.clone(),
            }
        );
    }

    #[test]
    fn a_root_without_a_manifest_hands_off_without_a_version() {
        let export = plan_handoff_export(vec![], None, "1.2.3").unwrap();
        let marker: HandoffMarker = serde_json::from_str(&export.marker).unwrap();
        assert_eq!(marker.storage_version, None);
        assert!(plan_handoff_export(vec![], Some("{"), "1.2.3").unwrap_err().contains("not JSON"));
    }

    #[test]
    fn the_import_writes_the_manifest_last() {
        let export = plan_handoff_export(
            vec![file("dashql-manifest.json", 5), file("workbooks/a/x", 1), file("clouds/local.hyper", 7)],
            Some(r#"{"storageVersion": 10}"#),
            "1.2.3",
        )
        .unwrap();
        let import = plan_handoff_import(Some(&export.marker), false).unwrap().unwrap();
        assert_eq!(paths(&import.files), ["clouds/local.hyper", "workbooks/a/x", "dashql-manifest.json"]);
        assert_eq!(import.app_version, "1.2.3");
    }

    #[test]
    fn imports_only_into_a_root_without_a_manifest() {
        let export = plan_handoff_export(vec![file("dashql-manifest.json", 5)], None, "1.2.3").unwrap();
        assert_eq!(plan_handoff_import(None, false), Ok(None));
        assert_eq!(plan_handoff_import(Some(&export.marker), true), Ok(None));
        assert!(plan_handoff_import(Some(&export.marker), false).unwrap().is_some());
    }

    #[test]
    fn refuses_a_marker_it_cant_read_or_trust() {
        assert!(plan_handoff_import(Some("{"), false).unwrap_err().contains("can't be read"));
        let marker = |format: i64, version: i64, path: &str| {
            format!(
                r#"{{"format": {format}, "appVersion": "9.0.0", "storageVersion": {version}, "files": [{{"path": "{path}", "size": 1}}]}}"#
            )
        };
        assert!(plan_handoff_import(Some(&marker(HANDOFF_FORMAT + 1, 1, "a")), false).unwrap_err().contains("format"));
        assert!(plan_handoff_import(Some(&marker(1, STORAGE_VERSION + 1, "a")), false)
            .unwrap_err()
            .contains("storage version"));
        assert!(plan_handoff_import(Some(&marker(1, 1, "../a")), false).unwrap_err().contains("doesn't carry"));
        assert!(plan_handoff_import(Some(&marker(1, 1, "instances/i/user.hyper")), false).is_err());
    }
}
