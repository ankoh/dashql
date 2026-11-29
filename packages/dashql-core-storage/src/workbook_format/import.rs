//! The import of a `.dashql` archive and of a workbook folder that the user picked.
//!
//! The ZIP stays with the host: it lists the entries of the archive, `plan_archive` decides what each entry is and
//! what the host reads of it, and the host hands back what it read. An archive with `workbook_versions.parquet` holds
//! the workbook tables (`docs/design/workbook_tables.md`), the host scans them with the embedded Hyper into Arrow IPC.
//! Archives of older versions hold the files of a workbook folder. A picked folder, e.g. of a browser, is read like
//! such an archive by the paths of its files (`plan_picked_folder`).

use std::collections::HashSet;

use dashql_core::error::{Error, Result};

use crate::workbook_format::bundle::{
    assemble_workbook_bundle, check_workbook_bundle, is_bundle_catalog_path, read_workbook_bundle_head, DataFileData,
    ScriptData, WorkbookBundle, WorkbookBundleResult,
};
use crate::workbook_format::layout::{
    validate_data_file_name, DRAFT_SCRIPT_FILE, STORAGE_ATTACHMENTS_FOLDER, STORAGE_SCRIPTS_FOLDER,
};
use crate::workbook_format::migration::MigrationFolder;
use crate::workbook_format::results::{is_result_key, RESULTS_FOLDER};
use crate::workbook_format::tables::{
    is_data_table_name, WorkbookTableName, WorkbookTables, RESULT_TABLE_PREFIX, TABLE_FILE_EXTENSION,
};
use dashql_core_runtime::natural::sort_naturally;

/// The error prefix of archives
pub const ARCHIVE_ERROR_PREFIX: &str = "Invalid ZIP";

/// The error prefix of workbook folders
pub const FOLDER_ERROR_PREFIX: &str = "Invalid workbook folder";

/// An entry of an archive as the host lists it
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveEntry {
    /// The file name of the entry, a path
    pub filename: String,
    /// Is it a directory?
    pub directory: bool,
}

fn invalid(prefix: &str, message: impl std::fmt::Display) -> Error {
    Error::invalid_argument(format!("{prefix}: {message}"))
}

fn archive_error(message: impl std::fmt::Display) -> Error {
    invalid(ARCHIVE_ERROR_PREFIX, message)
}

/// Normalize the path of an entry: slashes, no empty or `.` parts. Absolute paths, `..` and NUL fail, their errors
/// start with `prefix`.
pub fn normalize_bundle_path(input: &str, prefix: &str) -> Result<String> {
    if input.contains('\0') {
        return Err(invalid(prefix, format!("NUL in path {input}")));
    }
    let path = input.replace('\\', "/");
    if path.starts_with('/') {
        return Err(invalid(prefix, format!("absolute path {input}")));
    }
    let mut parts = Vec::new();
    for part in path.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(invalid(prefix, format!("path traversal {input}")));
        }
        parts.push(part);
    }
    Ok(parts.join("/"))
}

/// The key under which two paths denote the same destination
pub fn destination_key(path: &str) -> String {
    path.to_lowercase()
}

/// Is a key the key of a top-level file of a workbook folder? Older versions name the files differently.
fn is_top_level_file(key: &str) -> bool {
    !key.contains('/') && key.starts_with("dashql-")
}

/// Is a path a file of a workbook folder that an import reads?
fn is_bundle_file(path: &str) -> bool {
    let key = destination_key(path);
    is_top_level_file(&key)
        || is_bundle_catalog_path(path)
        || key.starts_with(&format!("{STORAGE_ATTACHMENTS_FOLDER}/"))
        || key.starts_with(&format!("{RESULTS_FOLDER}/"))
        || (key.starts_with(&format!("{STORAGE_SCRIPTS_FOLDER}/")) && key.ends_with(".sql"))
}

/// Check the path of an attachment: directly inside `attachments/`, a valid attachment name
fn validate_data_path(path: &str, prefix: &str) -> Result<()> {
    let folder = format!("{STORAGE_ATTACHMENTS_FOLDER}/");
    if !path.replace('\\', "/").to_lowercase().starts_with(&folder) || path.to_lowercase() == folder {
        return Ok(());
    }
    let parts: Vec<&str> = path.split('/').collect();
    match parts.as_slice() {
        [folder, name] if folder.to_lowercase() == STORAGE_ATTACHMENTS_FOLDER => validate_data_file_name(name),
        _ => Err(invalid(prefix, format!("attachments must be directly inside attachments/: {path}"))),
    }
}

/// What an entry of a table archive is
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TableArchiveEntry {
    /// A workbook table, the host scans its Parquet file into Arrow IPC (`WorkbookTables::decode_table`)
    Table(WorkbookTableName),
    /// The Parquet file of an attachment or a result table. The host keeps a result stored as a slice of the archive
    /// (`stored_slice`) with the CRC-32 of the entry, and reads every other file with its CRC-32 checked.
    Data { table_name: String, stored_slice: bool },
}

/// What an entry of an archive of a workbook folder is
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FolderArchiveEntry {
    /// A top-level file or a catalog file, read as text into the migration folder under the path
    Text { path: String },
    /// A script, read as text
    Script { name: String },
    /// An attachment, read as bytes
    Attachment { name: String },
    /// A stored result of a script, a slice of the archive if it is stored, else inflated with its CRC-32 checked
    Result { key: String },
}

/// What the host reads of an archive
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArchivePlan {
    /// An archive of workbook tables, the entries by their index in the listing. Reading it needs the embedded Hyper.
    Tables(Vec<(usize, TableArchiveEntry)>),
    /// An archive of a workbook folder of an older version, the entries by their index in the listing: the texts,
    /// the scripts and the attachments in natural order, then the results
    Folder(FolderArchivePlan),
}

/// The entries of an archive of a workbook folder
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderArchivePlan {
    /// The entries to read, by their index in the listing
    pub entries: Vec<(usize, FolderArchiveEntry)>,
    /// An error of the scripts, raised after the workbook file was read like the app does
    pub script_error: Option<String>,
    /// The prefix of the errors of the source, an archive or a folder
    pub error_prefix: &'static str,
}

/// The file name of the versions table, it marks an archive of workbook tables
fn workbook_table_file() -> String {
    WorkbookTableName::Versions.file_name()
}

/// Decide what the entries of an archive are. Fails on paths that escape, duplicates and misplaced files.
pub fn plan_archive(entries: &[ArchiveEntry]) -> Result<ArchivePlan> {
    let marker = workbook_table_file();
    if entries.iter().any(|entry| !entry.directory && destination_key(&entry.filename) == marker) {
        plan_table_archive(entries).map(ArchivePlan::Tables)
    } else {
        plan_folder_archive(entries, ARCHIVE_ERROR_PREFIX).map(ArchivePlan::Folder)
    }
}

fn plan_table_archive(entries: &[ArchiveEntry]) -> Result<Vec<(usize, TableArchiveEntry)>> {
    let mut plan = Vec::new();
    let mut seen = HashSet::new();
    for (index, entry) in entries.iter().enumerate() {
        let path = normalize_bundle_path(&entry.filename, ARCHIVE_ERROR_PREFIX)?;
        if entry.directory || path.contains('/') || !destination_key(&path).ends_with(TABLE_FILE_EXTENSION) {
            continue;
        }
        let Some(table_name) = path.len().checked_sub(TABLE_FILE_EXTENSION.len()).and_then(|end| path.get(..end))
        else {
            continue;
        };
        if !seen.insert(destination_key(table_name)) {
            return Err(archive_error(format!("duplicate table {path}")));
        }
        if let Some(table) = WorkbookTableName::parse(table_name) {
            plan.push((index, TableArchiveEntry::Table(table)));
        } else if is_data_table_name(table_name) {
            plan.push((
                index,
                TableArchiveEntry::Data {
                    table_name: table_name.to_string(),
                    stored_slice: table_name.starts_with(RESULT_TABLE_PREFIX),
                },
            ));
        }
    }
    Ok(plan)
}

/// Decide what the files of a workbook folder that the user picked are, by their paths: the name of the picked folder
/// and the path in it, e.g. `webkitRelativePath` of a browser, in NFC. The folder is read like an archive of a workbook
/// folder, the entries of the plan by their index in `paths`. Fails on paths that escape, files outside of one picked
/// folder, duplicates and misplaced files.
pub fn plan_picked_folder(paths: &[String]) -> Result<FolderArchivePlan> {
    let mut root: Option<String> = None;
    let mut entries = Vec::with_capacity(paths.len());
    for path in paths {
        let normalized = normalize_bundle_path(path, FOLDER_ERROR_PREFIX)?;
        let Some((folder, rest)) = normalized.split_once('/') else {
            return Err(invalid(FOLDER_ERROR_PREFIX, format!("file is outside of the picked folder: {path}")));
        };
        match &root {
            Some(root) if root != folder => {
                return Err(invalid(FOLDER_ERROR_PREFIX, "the selection holds several folders"));
            }
            Some(_) => {}
            None => root = Some(folder.to_string()),
        }
        entries.push(ArchiveEntry { filename: rest.to_string(), directory: false });
    }
    plan_folder_archive(&entries, FOLDER_ERROR_PREFIX)
}

fn plan_folder_archive(entries: &[ArchiveEntry], prefix: &'static str) -> Result<FolderArchivePlan> {
    let mut destinations: Vec<(String, String, usize)> = Vec::new();
    let mut keys = HashSet::new();
    for (index, entry) in entries.iter().enumerate() {
        validate_data_path(&entry.filename, prefix)?;
        let path = normalize_bundle_path(&entry.filename, prefix)?;
        validate_data_path(&path, prefix)?;
        if entry.directory || !is_bundle_file(&path) {
            continue;
        }
        let key = destination_key(&path);
        if !keys.insert(key.clone()) {
            return Err(invalid(prefix, format!("duplicate destination {path}")));
        }
        destinations.push((key, path, index));
    }
    let mut plan = FolderArchivePlan { entries: Vec::new(), script_error: None, error_prefix: prefix };
    // The top-level files are migrated in memory, the scripts and attachments are read as they are
    for (key, path, index) in &destinations {
        if is_top_level_file(key) || is_bundle_catalog_path(path) {
            let path = if is_bundle_catalog_path(path) { path.clone() } else { key.clone() };
            plan.entries.push((*index, FolderArchiveEntry::Text { path }));
        }
    }
    let scripts_prefix = format!("{STORAGE_SCRIPTS_FOLDER}/");
    let mut scripts: Vec<(usize, String)> = Vec::new();
    for (key, path, index) in &destinations {
        if !key.starts_with(&scripts_prefix) || !key.ends_with(".sql") {
            continue;
        }
        let parts: Vec<&str> = path.split('/').collect();
        let [_, name] = parts.as_slice() else {
            plan.script_error
                .get_or_insert_with(|| format!("{prefix}: SQL scripts must be directly inside scripts/: {path}"));
            continue;
        };
        if destination_key(name) == DRAFT_SCRIPT_FILE {
            plan.script_error.get_or_insert_with(|| format!("{prefix}: draft scripts are not supported: {path}"));
            continue;
        }
        scripts.push((*index, name.to_string()));
    }
    sort_naturally(&mut scripts, |(_, name)| name.as_str());
    plan.entries.extend(scripts.into_iter().map(|(index, name)| (index, FolderArchiveEntry::Script { name })));
    let attachments_prefix = format!("{STORAGE_ATTACHMENTS_FOLDER}/");
    let mut attachments: Vec<(usize, &str)> = destinations
        .iter()
        .filter(|(key, _, _)| key.starts_with(&attachments_prefix))
        .map(|(_, path, index)| (*index, path.as_str()))
        .collect();
    sort_naturally(&mut attachments, |(_, path)| *path);
    for (index, path) in attachments {
        let name = path.split('/').nth(1).unwrap_or("").to_string();
        plan.entries.push((index, FolderArchiveEntry::Attachment { name }));
    }
    // The results of older versions, named after their keys. Other files of the folder are ignored.
    for (_, path, index) in &destinations {
        let parts: Vec<&str> = path.split('/').collect();
        if let [folder, file] = parts.as_slice() {
            if *folder == RESULTS_FOLDER {
                if let Some(key) = file.strip_suffix(".parquet").filter(|key| is_result_key(key)) {
                    plan.entries.push((*index, FolderArchiveEntry::Result { key: key.to_string() }));
                }
            }
        }
    }
    Ok(plan)
}

/// What the host read of an archive of a workbook folder
#[derive(Debug, Clone, PartialEq)]
pub struct FolderArchiveFiles<B> {
    /// The texts of the top-level files and the catalog files, by their path in the plan
    pub texts: Vec<(String, String)>,
    /// The scripts in the order of the plan
    pub scripts: Vec<ScriptData>,
    /// The attachments in the order of the plan
    pub data: Vec<DataFileData<B>>,
    /// The results in the order of the plan
    pub results: Vec<WorkbookBundleResult<B>>,
}

/// The bundle of an archive of a workbook folder: the top-level files are migrated in memory, the file lists are
/// reconciled with the scripts and attachments
pub fn read_folder_archive<B>(plan: &FolderArchivePlan, files: FolderArchiveFiles<B>) -> Result<WorkbookBundle<B>> {
    let mut folder = MigrationFolder::new(files.texts);
    let head = read_workbook_bundle_head(&mut folder, plan.error_prefix)?;
    if let Some(error) = &plan.script_error {
        return Err(Error::invalid_argument(error.clone()));
    }
    let mut bundle = assemble_workbook_bundle(head.workbook, head.catalogs, files.scripts, files.data);
    bundle.results = files.results;
    check_workbook_bundle(&bundle, plan.error_prefix)?;
    Ok(bundle)
}

/// The bundle of an archive of workbook tables that the host read
pub fn read_table_archive<B: Clone>(tables: &WorkbookTables<B>) -> Result<WorkbookBundle<B>> {
    crate::workbook_format::tables::workbook_tables_to_bundle(tables, ARCHIVE_ERROR_PREFIX)
}
