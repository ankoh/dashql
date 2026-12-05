//! The storage migration snapshot encoder: a storage root of some storage version, or a workbook folder of some format
//! version, and what the migration makes of it.
//!
//! A root case lists the files of the root by path (`files`), the empty directories (`empty-dirs`) and the files of the
//! native folders by absolute path (`native-files`), `native-folders: false` for a platform without native folders.
//! The directories of the files exist, so do the native folders that hold files. The migration runs on a fake storage
//! in memory (`FakeRoot`), the snapshot shows its summary or its error, the native folders it claimed, its log, the
//! files and the empty directories after it, and the summary of a second start (`rerun`).
//!
//! A folder case lists the top-level files of a workbook folder (`folder`) and migrates it to `target-version`, the
//! current format by default. The snapshot shows the result, the writes and removals in their order, the files after it
//! and the result of a second run (`rerun`).

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::pin::pin;
use std::rc::Rc;
use std::sync::Arc;
use std::task::{Context, Poll, Wake, Waker};

use super::Map;
use crate::ryml::Node;
use dashql_core_runtime::host::{HostError, LogLevel};
use dashql_core_storage::storage::FileStamp;
use dashql_core_storage::workbook_format::data::WORKBOOK_FORMAT_VERSION;
use dashql_core_storage::workbook_format::migration::{migrate_folder, FolderHost};
use dashql_core_storage::workbook_format::storage_migration::{
    migrate_storage, DirEntry, StorageMigrationSummary, StorageRootHost,
};
use yaml_rust2::Yaml;

// The executor: the fake resolves every call right away

struct NoopWaker;

impl Wake for NoopWaker {
    fn wake(self: Arc<Self>) {}
}

/// Run a future of the fake storage to its end
pub fn block_on<F: Future>(future: F) -> F::Output {
    let waker = Waker::from(Arc::new(NoopWaker));
    let mut context = Context::from_waker(&waker);
    let mut future = pin!(future);
    loop {
        if let Poll::Ready(output) = future.as_mut().poll(&mut context) {
            return output;
        }
    }
}

// The storage

/// The files and directories of a fake storage root and of its native folders
#[derive(Default)]
pub struct Fs {
    /// The files of the root by path
    pub files: BTreeMap<String, String>,
    /// The directories of the root by path
    pub dirs: BTreeSet<String>,
    /// The files of native folders by absolute path
    pub native_files: BTreeMap<String, String>,
    /// The native folders that exist
    pub native_dirs: BTreeSet<String>,
    /// Does the platform have native folders?
    pub has_native: bool,
    /// The native folders that were claimed, in order
    pub claims: Vec<String>,
    /// The log lines, `<level>: <message> (<key>=<value>, ...)`
    pub logs: Vec<String>,
    /// The operations that changed something or tried to, in order
    pub ops: u32,
    /// The operation that fails, by its number, e.g. to interrupt a migration
    pub fail_at: Option<u32>,
    /// Does the platform fail to give a UUID?
    pub no_uuids: bool,
}

impl Fs {
    /// Create a directory of the root and its parents
    pub fn create_dirs(&mut self, path: &str) {
        let mut current = String::new();
        for part in path.split('/').filter(|part| !part.is_empty()) {
            if !current.is_empty() {
                current.push('/');
            }
            current.push_str(part);
            self.dirs.insert(current.clone());
        }
    }

    fn exists(&self, path: &str) -> bool {
        path.is_empty() || self.dirs.contains(path)
    }

    /// Count an operation that changes the storage, the one to fail fails before it changes anything
    fn change(&mut self) -> Result<(), HostError> {
        let op = self.ops;
        self.ops += 1;
        if self.fail_at == Some(op) {
            return Err(HostError::new(format!("injected failure of operation {op}")));
        }
        Ok(())
    }
}

/// The parent directory of a path, empty for the root
pub fn parent(path: &str) -> &str {
    path.rsplit_once('/').map(|(parent, _)| parent).unwrap_or("")
}

/// A path below a directory
fn below(dir: &str, path: &str) -> Option<String> {
    if dir.is_empty() {
        return Some(path.to_string());
    }
    path.strip_prefix(dir).and_then(|rest| rest.strip_prefix('/')).map(str::to_string)
}

/// A storage root in memory, its clock stands at 2026-01-01 and its UUIDs count up from
/// `00000000-0000-4000-8000-000000000001`
#[derive(Clone, Default)]
pub struct FakeRoot {
    pub fs: Rc<RefCell<Fs>>,
    /// The number of the last UUID given
    pub next_uuid: Rc<Cell<u32>>,
}

/// A workbook folder of a fake storage root, below the root or native
#[derive(Clone)]
pub struct FakeFolder {
    fs: Rc<RefCell<Fs>>,
    native: bool,
    dir: String,
}

impl FolderHost for FakeFolder {
    async fn read_text(&self, name: &str) -> Result<Option<String>, HostError> {
        let fs = self.fs.borrow();
        let path = format!("{}/{name}", self.dir);
        Ok(if self.native { fs.native_files.get(&path).cloned() } else { fs.files.get(&path).cloned() })
    }

    async fn write_text(&self, name: &str, text: &str) -> Result<Option<FileStamp>, HostError> {
        let mut fs = self.fs.borrow_mut();
        fs.change()?;
        let path = format!("{}/{name}", self.dir);
        if self.native {
            fs.native_files.insert(path, text.to_string());
        } else {
            fs.files.insert(path, text.to_string());
        }
        Ok(None)
    }

    async fn remove(&self, name: &str) -> Result<(), HostError> {
        let mut fs = self.fs.borrow_mut();
        fs.change()?;
        let path = format!("{}/{name}", self.dir);
        if self.native {
            fs.native_files.remove(&path);
        } else {
            fs.files.remove(&path);
        }
        Ok(())
    }
}

impl StorageRootHost for FakeRoot {
    type Folder = FakeFolder;

    fn now(&self) -> f64 {
        1_767_225_600_000.0
    }

    fn log(&self, level: LogLevel, message: &str, details: &[(&str, &str)]) {
        let mut line = format!("{}: {message}", level.name());
        if !details.is_empty() {
            let details: Vec<String> = details.iter().map(|(key, value)| format!("{key}={value}")).collect();
            line.push_str(&format!(" ({})", details.join(", ")));
        }
        self.fs.borrow_mut().logs.push(line);
    }

    async fn read_text(&self, path: &str) -> Result<Option<String>, HostError> {
        Ok(self.fs.borrow().files.get(path).cloned())
    }

    async fn write_text(&self, path: &str, text: &str) -> Result<(), HostError> {
        let mut fs = self.fs.borrow_mut();
        fs.change()?;
        fs.create_dirs(parent(path));
        fs.files.insert(path.to_string(), text.to_string());
        Ok(())
    }

    async fn create_directory(&self, path: &str) -> Result<(), HostError> {
        let mut fs = self.fs.borrow_mut();
        fs.change()?;
        fs.create_dirs(path);
        Ok(())
    }

    async fn remove(&self, path: &str) -> Result<(), HostError> {
        let mut fs = self.fs.borrow_mut();
        fs.change()?;
        fs.files.retain(|file, _| file != path && below(path, file).is_none());
        fs.dirs.retain(|dir| dir != path && below(path, dir).is_none());
        Ok(())
    }

    async fn list(&self, path: &str) -> Result<Option<Vec<DirEntry>>, HostError> {
        let fs = self.fs.borrow();
        if !fs.exists(path) {
            return Ok(None);
        }
        let mut entries: Vec<DirEntry> = fs
            .dirs
            .iter()
            .filter(|dir| parent(dir) == path && dir.as_str() != path)
            .map(|dir| DirEntry { name: dir.rsplit('/').next().unwrap_or_default().to_string(), directory: true })
            .collect();
        entries.extend(
            fs.files.keys().filter(|file| parent(file) == path).map(|file| DirEntry {
                name: file.rsplit('/').next().unwrap_or_default().to_string(),
                directory: false,
            }),
        );
        Ok(Some(entries))
    }

    async fn copy_directory(&self, from: &str, to: &str, keep_existing: bool) -> Result<(), HostError> {
        let mut fs = self.fs.borrow_mut();
        fs.change()?;
        fs.create_dirs(to);
        let dirs: Vec<String> = fs.dirs.iter().filter_map(|dir| below(from, dir)).collect();
        for dir in dirs {
            fs.create_dirs(&format!("{to}/{dir}"));
        }
        let files: Vec<(String, String)> =
            fs.files.iter().filter_map(|(file, text)| Some((below(from, file)?, text.clone()))).collect();
        for (file, text) in files {
            let target = format!("{to}/{file}");
            if keep_existing && fs.files.contains_key(&target) {
                continue;
            }
            fs.files.insert(target, text);
        }
        Ok(())
    }

    fn folder(&self, path: &str) -> FakeFolder {
        FakeFolder { fs: self.fs.clone(), native: false, dir: path.to_string() }
    }

    async fn native_folder(&self, native_path: &str) -> Result<Option<FakeFolder>, HostError> {
        let mut fs = self.fs.borrow_mut();
        if !fs.has_native {
            return Ok(None);
        }
        fs.claims.push(native_path.to_string());
        Ok(fs.native_dirs.contains(native_path).then(|| FakeFolder {
            fs: self.fs.clone(),
            native: true,
            dir: native_path.to_string(),
        }))
    }

    fn random_uuid(&self) -> Result<String, HostError> {
        if self.fs.borrow().no_uuids {
            return Err(HostError::new("no UUID"));
        }
        self.next_uuid.set(self.next_uuid.get() + 1);
        Ok(format!("00000000-0000-4000-8000-{:012}", self.next_uuid.get()))
    }
}

impl FakeRoot {
    /// A storage with native folders, like the desktop app
    pub fn with_native_folders() -> FakeRoot {
        let root = FakeRoot::default();
        root.fs.borrow_mut().has_native = true;
        root
    }

    /// Write a file of the root with its directories
    pub fn set(&self, path: &str, text: impl Into<String>) {
        let mut fs = self.fs.borrow_mut();
        fs.create_dirs(parent(path));
        fs.files.insert(path.to_string(), text.into());
    }

    /// Create a directory of the root with its parents
    pub fn dir(&self, path: &str) {
        self.fs.borrow_mut().create_dirs(path);
    }

    /// Write a file of a native folder, the folder exists
    pub fn native(&self, path: &str, text: impl Into<String>) {
        let mut fs = self.fs.borrow_mut();
        fs.native_dirs.insert(parent(path).to_string());
        fs.native_files.insert(path.to_string(), text.into());
    }

    /// The text of a file of the root
    pub fn text(&self, path: &str) -> Option<String> {
        self.fs.borrow().files.get(path).cloned()
    }

    /// Migrate the storage
    pub fn migrate(&self) -> Result<StorageMigrationSummary, HostError> {
        block_on(migrate_storage(self))
    }

    /// The files and directories of the root and the files of the native folders
    pub fn tree(&self) -> Tree {
        let fs = self.fs.borrow();
        Tree { files: fs.files.clone(), dirs: fs.dirs.clone(), native_files: fs.native_files.clone() }
    }
}

/// What a storage holds
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Tree {
    pub files: BTreeMap<String, String>,
    pub dirs: BTreeSet<String>,
    pub native_files: BTreeMap<String, String>,
}

impl Tree {
    /// The directories that hold neither files nor directories
    pub fn empty_dirs(&self) -> Vec<&str> {
        self.dirs
            .iter()
            .filter(|dir| {
                !self.files.keys().any(|file| below(dir, file).is_some())
                    && !self.dirs.iter().any(|other| below(dir, other).is_some())
            })
            .map(String::as_str)
            .collect()
    }
}

// The cases

/// The text entries of a mapping of a case, path or name to the file text
fn texts(node: &Yaml, key: &str) -> Result<Vec<(String, String)>, String> {
    match node {
        Yaml::BadValue | Yaml::Null => Ok(Vec::new()),
        Yaml::Hash(hash) => hash
            .iter()
            .map(|(path, text)| match (path.as_str(), text.as_str()) {
                (Some(path), Some(text)) => Ok((path.to_string(), text.to_string())),
                _ => Err(format!("{key}: a path maps to the text of its file, {path:?}: {text:?}")),
            })
            .collect(),
        _ => Err(format!("{key}: expected a mapping of paths to texts")),
    }
}

/// Is a case one of a workbook folder?
pub fn is_folder_case(case: &Yaml) -> bool {
    !matches!(case["folder"], Yaml::BadValue)
}

/// The storage root of a root case
pub fn root_of_case(case: &Yaml) -> Result<FakeRoot, String> {
    let root = FakeRoot::default();
    root.fs.borrow_mut().has_native = case["native-folders"].as_bool().unwrap_or(true);
    for (path, text) in texts(&case["files"], "files")? {
        root.set(&path, text);
    }
    for dir in case["empty-dirs"].as_vec().into_iter().flatten() {
        root.dir(dir.as_str().ok_or("empty-dirs: expected paths")?);
    }
    for (path, text) in texts(&case["native-files"], "native-files")? {
        root.native(&path, text);
    }
    Ok(root)
}

/// The text of a file: a block literal if it spans lines
fn file_text(text: &str) -> Node {
    if text.contains('\n') {
        Node::literal(text)
    } else {
        Node::auto(text)
    }
}

fn encode_files<'a>(files: impl Iterator<Item = (&'a String, &'a String)>) -> Node {
    let mut map = Map::new();
    for (path, text) in files {
        map.insert(path, file_text(text));
    }
    map.into_node()
}

fn encode_summary(summary: &StorageMigrationSummary) -> Node {
    let mut map = Map::new();
    map.int("steps", summary.steps.into());
    map.int("workbooks", summary.workbooks.into());
    map.into_flow_node()
}

/// Migrate the storage of a root case and encode what it holds after it
fn encode_root_case(case: &Yaml) -> Result<Node, String> {
    let root = root_of_case(case)?;
    let first = root.migrate();
    let mut out = Map::new();
    match &first {
        Ok(summary) => out.insert("summary", encode_summary(summary)),
        Err(error) => out.quoted("error", error.message()),
    };
    let (claims, logs) = {
        let fs = root.fs.borrow();
        (fs.claims.clone(), fs.logs.clone())
    };
    if !claims.is_empty() {
        out.insert("claims", Node::seq(claims.into_iter().map(Node::auto).collect()));
    }
    if !logs.is_empty() {
        out.insert("log", Node::seq(logs.into_iter().map(Node::auto).collect()));
    }
    let tree = root.tree();
    out.insert("files", encode_files(tree.files.iter()));
    let empty_dirs = tree.empty_dirs();
    if !empty_dirs.is_empty() {
        out.insert("empty-dirs", Node::seq(empty_dirs.into_iter().map(Node::auto).collect()));
    }
    if !tree.native_files.is_empty() {
        out.insert("native-files", encode_files(tree.native_files.iter()));
    }
    if first.is_ok() {
        let rerun = root.migrate().map_err(|error| format!("the second start fails: {}", error.message()))?;
        out.insert("rerun", encode_summary(&rerun));
    }
    Ok(out.into_node())
}

/// A workbook folder in memory that records its writes and removals
#[derive(Clone, Default)]
pub struct MemoryFolder {
    pub files: Rc<RefCell<BTreeMap<String, String>>>,
    pub operations: Rc<RefCell<Vec<String>>>,
}

impl FolderHost for MemoryFolder {
    async fn read_text(&self, name: &str) -> Result<Option<String>, HostError> {
        Ok(self.files.borrow().get(name).cloned())
    }

    async fn write_text(&self, name: &str, text: &str) -> Result<Option<FileStamp>, HostError> {
        self.operations.borrow_mut().push(format!("write {name}"));
        self.files.borrow_mut().insert(name.to_string(), text.to_string());
        Ok(None)
    }

    async fn remove(&self, name: &str) -> Result<(), HostError> {
        self.operations.borrow_mut().push(format!("remove {name}"));
        self.files.borrow_mut().remove(name);
        Ok(())
    }
}

/// Migrate the workbook folder of a folder case and encode what it holds after it
fn encode_folder_case(case: &Yaml) -> Result<Node, String> {
    let folder = MemoryFolder::default();
    folder.files.borrow_mut().extend(texts(&case["folder"], "folder")?);
    let target = case["target-version"].as_i64().unwrap_or(WORKBOOK_FORMAT_VERSION);
    let mut out = Map::new();
    let first = block_on(migrate_folder(&folder, target));
    match &first {
        Ok(result) => out.plain("result", result.as_str()),
        Err(error) => out.quoted("error", error.message()),
    };
    let operations = folder.operations.borrow().clone();
    if !operations.is_empty() {
        out.insert("operations", Node::seq(operations.into_iter().map(Node::auto).collect()));
    }
    out.insert("files", encode_files(folder.files.borrow().iter()));
    if first.is_ok() {
        let rerun = block_on(migrate_folder(&folder, target))
            .map_err(|error| format!("the second run fails: {}", error.message()))?;
        out.plain("rerun", rerun.as_str());
    }
    Ok(out.into_node())
}

/// Migrate the storage root or the workbook folder of a case and encode the outcome as a styled tree
pub fn encode_storage_migration_case(case: &Yaml) -> Result<Node, String> {
    if is_folder_case(case) {
        encode_folder_case(case)
    } else {
        encode_root_case(case)
    }
}

/// Migrate the storage root or the workbook folder of a case and encode the outcome
pub fn encode_case(case: &Yaml) -> Result<Yaml, String> {
    encode_storage_migration_case(case).map(|node| node.to_yaml())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_the_directories_without_content() {
        let root = FakeRoot::default();
        root.set("a/b/c.txt", "c");
        root.dir("a/d");
        root.dir("e/f");
        assert_eq!(root.tree().empty_dirs(), ["a/d", "e/f"]);
    }
}
