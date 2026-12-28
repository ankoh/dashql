// The migrations of the storage root that the snapshots (tests/snapshots/migration/) can't show: migrations
// that fail at an operation or without a UUID and run again, the plan of the global connections, and the stamps of a
// folder migration. The fake storage in memory is the one of the snapshots.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use dashql_core_runtime::host::HostError;
use dashql_core_storage::storage::{ExpectedStamp, FileStamp, FolderListing, FolderStamps};
use dashql_core_storage::workbook_format::data::STORAGE_VERSION;
use dashql_core_storage::workbook_format::migration::{migrate_stamped_folder, FolderHost, WorkbookMigrationResult};
use dashql_core_storage::workbook_format::storage_migration::{
    plan_connection_migration, MigratingSession, STORAGE_MIGRATION_STEPS,
};
use dashql_snapshots::encode::migration::{FakeRoot, Tree};
use dashql_snapshots::executor::block_on_alone;
use serde_json::{json, Value};

const SESSION_A: &str = "11111111-0000-4000-8000-00000000000a";
const SESSION_B: &str = "11111111-0000-4000-8000-00000000000b";
const SESSION_C: &str = "11111111-0000-4000-8000-00000000000c";
const DB_A: &str = "aaaaaaaa-0000-4000-8000-00000000000a";
const DB_B: &str = "aaaaaaaa-0000-4000-8000-00000000000b";
const DB_C: &str = "aaaaaaaa-0000-4000-8000-00000000000c";
const NATIVE_DIR: &str = "/home/user/session";

fn json_of(root: &FakeRoot, path: &str) -> Value {
    serde_json::from_str(&root.text(path).unwrap_or_else(|| panic!("missing {path}"))).unwrap()
}

fn dirs_starting_with(root: &FakeRoot, prefix: &str) -> Vec<String> {
    root.fs.borrow().dirs.iter().filter(|dir| dir.starts_with(prefix)).cloned().collect()
}

fn wasm() -> Value {
    json!({ "hyper": { "protocol": "WASM" } })
}

/// The metadata of a notebook of format version 2 on a database with params
fn notebook_on(notebook_id: &str, database_id: &str, params: Value) -> String {
    json!({
        "formatVersion": 2,
        "notebookId": notebook_id,
        "mainDatabase": { "databaseId": database_id, "params": params },
        "attachedDatabases": [],
        "metadata": {},
    })
    .to_string()
}

/// The metadata of a notebook of format version 2
fn notebook(notebook_id: &str, database_id: &str) -> String {
    notebook_on(notebook_id, database_id, wasm())
}

// The storage migration

#[test]
fn ends_with_the_current_storage_version() {
    let versions: Vec<i64> = STORAGE_MIGRATION_STEPS.iter().map(|step| step.version).collect();
    assert_eq!(versions, (2..=STORAGE_VERSION).collect::<Vec<_>>());
}

// Interrupted migrations

/// A storage of the first version with something for every step: notebooks in the root and in a native folder, a
/// database whose id an earlier database took (it gets a fresh id), catalog copies, the files of the shell and the
/// sessions that agents may access
fn old_storage() -> FakeRoot {
    let root = FakeRoot::with_native_folders();
    root.set(
        "dashql-manifest.json",
        json!({
            "notebooks": [{ "path": SESSION_A }, { "path": SESSION_B, "storageType": "native", "nativePath": NATIVE_DIR }, { "path": SESSION_C }],
            "appSettings": { "agentSessions": [SESSION_A] },
        })
        .to_string(),
    );
    root.dir("notebooks");
    for (session_id, database_id, params, relations) in [
        (SESSION_A, DB_A, wasm(), "CREATE TABLE a(id int);"),
        (SESSION_C, DB_A, trino("https://trino", ""), "CREATE TABLE c(id int);"),
    ] {
        root.dir(&format!("notebooks/{session_id}"));
        root.dir(&format!("notebooks/{session_id}/scripts"));
        root.set(&format!("notebooks/{session_id}/dashql-notebook.json"), notebook_on(session_id, database_id, params));
        root.set(&format!("notebooks/{session_id}/dashql-relations.sql"), relations);
        root.set(&format!("notebooks/{session_id}/scripts/1_a.sql"), "SELECT 1");
    }
    root.native(&format!("{NATIVE_DIR}/dashql-notebook.json"), notebook(SESSION_B, DB_B));
    root.dir("dashql-shell");
    root.set("dashql-shell/salesforce-login-history.json", "[]");
    root
}

/// What differs between two trees, for the message of a failed test
fn diff(actual: &Tree, expected: &Tree) -> Vec<String> {
    let files = |tree: &Tree| -> BTreeMap<String, String> {
        tree.files.iter().chain(tree.native_files.iter()).map(|(path, text)| (path.clone(), text.clone())).collect()
    };
    let (actual_files, expected_files) = (files(actual), files(expected));
    let mut out = Vec::new();
    for (path, text) in &actual_files {
        if expected_files.get(path) != Some(text) {
            out.push(format!("+ {path}: {text}"));
        }
    }
    for (path, text) in &expected_files {
        if actual_files.get(path) != Some(text) {
            out.push(format!("- {path}: {text}"));
        }
    }
    out.extend(actual.dirs.symmetric_difference(&expected.dirs).map(|dir| format!("~ dir {dir}")));
    out
}

/// The ids of the connections of the manifest
fn manifest_connection_ids(root: &FakeRoot) -> Vec<String> {
    let manifest = json_of(root, "dashql-manifest.json");
    manifest["connections"]
        .as_array()
        .map(|entries| entries.iter().filter_map(|e| e["id"].as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

/// The folders of connections that the manifest doesn't list
fn orphans(root: &FakeRoot) -> Vec<String> {
    let ids = manifest_connection_ids(root);
    dirs_starting_with(root, "connections/")
        .into_iter()
        .filter_map(|dir| dir.strip_prefix("connections/").map(str::to_string))
        .filter(|id| !id.contains('/') && !ids.contains(id))
        .collect()
}

/// The storage version of the manifest, 1 without one
fn storage_version(root: &FakeRoot) -> i64 {
    json_of(root, "dashql-manifest.json")["storageVersion"].as_i64().unwrap_or(1)
}

const FRESH_ID: &str = "00000000-0000-4000-8000-000000000001";

#[test]
fn repeats_a_migration_that_failed_at_any_operation_to_the_same_storage() {
    let reference = old_storage();
    assert_eq!(reference.migrate().unwrap().steps as usize, STORAGE_MIGRATION_STEPS.len());
    let expected = reference.tree();
    assert_eq!(manifest_connection_ids(&reference), [DB_A, FRESH_ID]);
    assert!(orphans(&reference).is_empty());
    assert_eq!(
        reference.text(&format!("connections/{FRESH_ID}/dashql-catalog-relations.sql")).as_deref(),
        Some("CREATE TABLE c(id int);")
    );
    let total = reference.fs.borrow().ops.len();

    let mut interrupted_at_versions = BTreeSet::new();
    for op in 0..total {
        let root = old_storage();
        root.fs.borrow_mut().fail_at = Some(op);
        let first = root.migrate();
        let failed_at_version = storage_version(&root);
        // The next start of the app runs the migration again, its fresh ids count from the start
        root.fs.borrow_mut().fail_at = None;
        root.next_uuid.set(0);
        root.migrate().unwrap_or_else(|error| panic!("operation {op}: {}", error.message()));
        assert_eq!(storage_version(&root), STORAGE_VERSION, "operation {op}");
        assert!(orphans(&root).is_empty(), "operation {op}: {:?}", orphans(&root));
        // A failure that stopped the migration leaves nothing behind. A failure that a step passed over loses a cache
        // or a best effort, e.g. a catalog copy.
        if first.is_err() {
            interrupted_at_versions.insert(failed_at_version);
            let actual = root.tree();
            assert!(actual == expected, "operation {op}: {:#?}", diff(&actual, &expected));
        }
    }
    // Every step was interrupted
    assert_eq!(interrupted_at_versions, (1..STORAGE_VERSION).collect::<BTreeSet<_>>());
}

#[test]
fn removes_the_catalogs_that_an_interrupted_step_copied_under_fresh_ids() {
    // Fail the operations one by one until the step of the global connections stops after it copied the catalog of
    // the fresh id and before the manifest lists the connections
    let fresh = format!("connections/{FRESH_ID}/dashql-catalog-relations.sql");
    let root = (0..200)
        .map(|op| {
            let root = old_storage();
            root.fs.borrow_mut().fail_at = Some(op);
            let failed = root.migrate().is_err();
            (root, failed)
        })
        .find(|(root, failed)| {
            *failed && root.text(&fresh).is_some() && json_of(root, "dashql-manifest.json").get("connections").is_none()
        })
        .map(|(root, _)| root)
        .expect("an interruption after the catalog copy");
    assert_eq!(storage_version(&root), 2);

    // The next run plans another fresh id, the catalog of the first one goes
    root.fs.borrow_mut().fail_at = None;
    root.migrate().unwrap();
    let second = "00000000-0000-4000-8000-000000000002";
    assert_eq!(manifest_connection_ids(&root), [DB_A, second]);
    assert_eq!(root.text(&fresh), None);
    assert!(dirs_starting_with(&root, &format!("connections/{FRESH_ID}")).is_empty());
    assert_eq!(
        root.text(&format!("connections/{second}/dashql-catalog-relations.sql")).as_deref(),
        Some("CREATE TABLE c(id int);")
    );
    assert!(orphans(&root).is_empty());
}

#[test]
fn fails_the_step_without_a_uuid_and_repeats_it_later() {
    let root = old_storage();
    root.fs.borrow_mut().no_uuids = true;
    assert!(root.migrate().unwrap_err().message().contains("no UUID"));
    // The step before is done, the step of the global connections wrote nothing
    assert_eq!(storage_version(&root), 2);
    assert!(json_of(&root, "dashql-manifest.json").get("connections").is_none());
    assert!(dirs_starting_with(&root, "connections").is_empty());
    root.fs.borrow_mut().no_uuids = false;
    root.migrate().unwrap();
    assert_eq!(manifest_connection_ids(&root), [DB_A, FRESH_ID]);
}

// The plan of the global connections

/// Session metadata of format version 4, the format the step reads
fn v4_session(session_id: &str, main: Value, attached: Value) -> MigratingSession {
    let data = json!({
        "formatVersion": 4, "name": "V2 Session", "attachedDatabases": attached, "metadata": {},
        "sessionId": session_id, "mainDatabase": main,
    });
    MigratingSession { session_id: session_id.to_string(), data: data.as_object().unwrap().clone() }
}

fn trino(endpoint: &str, secret: &str) -> Value {
    json!({ "trino": { "endpoint": endpoint, "auth": { "authType": "AUTH_BASIC", "basic": { "username": "user", "secret": secret } } } })
}

fn session(session_id: &str, database_id: &str, params: Value, draft: Option<Value>) -> MigratingSession {
    let mut main = json!({ "databaseId": database_id, "params": params });
    if let Some(draft) = draft {
        main["paramsDraft"] = draft;
    }
    v4_session(session_id, main, json!([]))
}

fn plan(
    sessions: &[MigratingSession],
) -> dashql_core_storage::workbook_format::storage_migration::ConnectionMigrationPlan {
    plan_connection_migration(sessions, "2026-10-22T00:00:00.000Z", &mut || {
        "00000000-0000-4000-8000-000000000000".to_string()
    })
}

fn entry_ids(entries: &[Value]) -> Vec<&str> {
    entries.iter().map(|entry| entry["id"].as_str().unwrap()).collect()
}

#[test]
fn consolidates_databases_with_equal_params_under_the_first_id() {
    let plan = plan(&[
        session(SESSION_A, DB_A, wasm(), None),
        session(SESSION_B, DB_B, wasm(), None),
        session(SESSION_C, DB_C, trino("https://trino", ""), None),
    ]);
    assert_eq!(entry_ids(&plan.entries), [DB_A, DB_C]);
    // Only the session that referenced the other id changes
    let rewritten: Vec<&str> = plan.rewrites.iter().map(|(id, _)| id.as_str()).collect();
    assert_eq!(rewritten, [SESSION_B]);
    assert_eq!(plan.rewrites[0].1["mainDatabase"], json!({ "databaseId": DB_A, "params": wasm() }));
    assert_eq!(
        plan.catalog_sources,
        [(DB_A.to_string(), SESSION_A.to_string()), (DB_C.to_string(), SESSION_C.to_string())]
    );
}

#[test]
fn keeps_databases_that_differ_in_a_secret_separate() {
    let plan = plan(&[
        session(SESSION_A, DB_A, trino("https://trino", "one"), None),
        session(SESSION_B, DB_B, trino("https://trino", "two"), None),
    ]);
    assert_eq!(entry_ids(&plan.entries), [DB_A, DB_B]);
    assert!(plan.rewrites.is_empty());
}

#[test]
fn consolidates_params_that_differ_in_the_draft_rows_of_a_form() {
    let mut with_rows = trino("https://trino", "");
    with_rows["trino"]["draftRows"] = json!([{ "key": "a" }]);
    let plan =
        plan(&[session(SESSION_A, DB_A, with_rows, None), session(SESSION_B, DB_B, trino("https://trino", ""), None)]);
    assert_eq!(entry_ids(&plan.entries), [DB_A]);
    assert_eq!(plan.entries[0]["params"], trino("https://trino", ""));
}

#[test]
fn moves_drafts_into_the_app_manifest_and_keeps_conflicting_drafts_in_connections_of_their_own() {
    let draft_one = trino("https://draft-one", "");
    let draft_two = trino("https://draft-two", "");
    let plan = plan(&[
        session(SESSION_A, DB_A, trino("https://trino", ""), None),
        session(SESSION_B, DB_B, trino("https://trino", ""), Some(draft_one.clone())),
        session(SESSION_C, DB_C, trino("https://trino", ""), Some(draft_two.clone())),
    ]);
    let drafts: Vec<(&str, &Value)> =
        plan.entries.iter().map(|entry| (entry["id"].as_str().unwrap(), &entry["paramsDraft"])).collect();
    assert_eq!(drafts, [(DB_A, &draft_one), (DB_C, &draft_two)]);
    // Every session drops its draft
    for (_, rewrite) in &plan.rewrites {
        assert!(rewrite["mainDatabase"].get("paramsDraft").is_none());
    }
    let rewrite = |session_id: &str| {
        plan.rewrites
            .iter()
            .find(|(id, _)| id == session_id)
            .map(|(_, data)| data["mainDatabase"]["databaseId"].clone())
    };
    assert_eq!(rewrite(SESSION_B), Some(json!(DB_A)));
    assert_eq!(rewrite(SESSION_C), Some(json!(DB_C)));
}

#[test]
fn dedupes_references_that_consolidate_within_a_session() {
    let plan = plan(&[v4_session(
        SESSION_A,
        json!({ "databaseId": DB_A, "params": wasm() }),
        json!([{ "databaseId": DB_B, "params": wasm() }, { "databaseId": DB_C, "params": trino("https://trino", "") }]),
    )]);
    assert_eq!(
        plan.rewrites[0].1["attachedDatabases"],
        json!([{ "databaseId": DB_C, "params": trino("https://trino", "") }])
    );
}

#[test]
fn gives_a_new_id_to_a_draft_whose_id_is_taken() {
    let draft = trino("https://draft", "");
    // Both drafts conflict and the second database reuses the id of the first
    let plan = plan(&[
        session(SESSION_A, DB_A, wasm(), Some(trino("https://draft-a", ""))),
        session(SESSION_B, DB_A, wasm(), Some(draft)),
    ]);
    assert_eq!(entry_ids(&plan.entries), [DB_A, "00000000-0000-4000-8000-000000000000"]);
}

// The migration of a workbook folder

/// A folder in memory that keeps stamps
#[derive(Clone, Default)]
struct MemoryFolder {
    files: Rc<RefCell<Vec<(String, String)>>>,
}

impl FolderHost for MemoryFolder {
    async fn read_text(&self, name: &str) -> Result<Option<String>, HostError> {
        Ok(self.files.borrow().iter().find(|(n, _)| n == name).map(|(_, text)| text.clone()))
    }

    async fn write_text(&self, name: &str, text: &str) -> Result<Option<FileStamp>, HostError> {
        let mut files = self.files.borrow_mut();
        match files.iter_mut().find(|(n, _)| n == name) {
            Some(file) => file.1 = text.to_string(),
            None => files.push((name.to_string(), text.to_string())),
        }
        Ok(Some(FileStamp { size: text.len() as f64, mtime_ms: 2.0 }))
    }

    async fn remove(&self, name: &str) -> Result<(), HostError> {
        self.files.borrow_mut().retain(|(n, _)| n != name);
        Ok(())
    }
}

#[test]
fn records_the_stamp_of_the_workbook_file_that_a_migration_of_an_acknowledged_folder_writes() {
    let old = json!({ "formatVersion": 10, "sessionId": SESSION_A, "sessionPath": "opfs://sessions/x", "name": "n" })
        .to_string();
    let folder = MemoryFolder::default();
    folder.files.borrow_mut().push(("dashql-session.json".to_string(), old));
    let stamps = FolderStamps::default();
    let before = FileStamp { size: 1.0, mtime_ms: 1.0 };
    stamps.acknowledge(SESSION_A, &FolderListing { workbook: Some(before), ..FolderListing::default() });
    assert_eq!(
        block_on_alone(migrate_stamped_folder(&folder, SESSION_A, &stamps)).unwrap(),
        WorkbookMigrationResult::Migrated
    );
    // The migration wrote the workbook file, the app's own write is no change outside the app
    let written = folder
        .files
        .borrow()
        .iter()
        .find(|(name, _)| name == "dashql-workbook.json")
        .map(|(_, text)| text.len() as f64);
    let stamp = FileStamp { size: written.unwrap(), mtime_ms: 2.0 };
    assert_eq!(stamps.expect_workbook(SESSION_A), ExpectedStamp::Stamp(stamp));
    let listing = FolderListing { workbook: Some(stamp), ..FolderListing::default() };
    assert!(stamps.changes(SESSION_A, &listing).is_empty());
}
