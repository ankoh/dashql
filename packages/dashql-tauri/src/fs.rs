//! The file system of the page, `dashqlHost.fs`, ported from `dashql:fs` of packages/dashql-native/src/main.ts with
//! its folder grants (folder_grants.ts) and atomic writes (atomic_write.ts).
//!
//! The page reaches only the folders that the user granted: a folder picked in a directory dialog of the host, or a
//! workbook folder that the storage registered before the grants existed, claimed once. The grants are a JSON list
//! of real paths in `folder-grants.json` of the data folder of the app, the file of the Electron app.

use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

/// The name of the grants in the data folder of the app
pub const FOLDER_GRANTS_FILE: &str = "folder-grants.json";

/// The files that mark a workbook folder: `STORAGE_WORKBOOK_FILE` of the app and its names before workbooks were
/// called sessions, and notebooks before that
pub const WORKBOOK_FILES: [&str; 3] = ["dashql-workbook.json", "dashql-session.json", "dashql-notebook.json"];

/// The size and modification time of a file, they change whenever the file is written
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FileStamp {
    pub size: u64,
    pub mtime_ms: f64,
}

impl FileStamp {
    fn of(metadata: &std::fs::Metadata) -> FileStamp {
        FileStamp { size: metadata.len(), mtime_ms: mtime_ms(metadata) }
    }

    fn to_json(self) -> Value {
        json!({ "size": self.size, "mtimeMs": self.mtime_ms })
    }
}

/// The modification time in milliseconds since 1970, with the fraction, as `mtimeMs` of Node
fn mtime_ms(metadata: &std::fs::Metadata) -> f64 {
    match metadata.modified().map(|time| time.duration_since(UNIX_EPOCH)) {
        Ok(Ok(since)) => since.as_nanos() as f64 / 1e6,
        _ => 0.0,
    }
}

fn is_missing(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::NotFound
}

/// The folders that the page may access, see the module
pub struct FolderGrants {
    file: PathBuf,
    /// The real paths of the granted folders. The lock also orders the saves
    roots: Mutex<BTreeSet<PathBuf>>,
    /// The grants file didn't exist when the app started, the storage may claim its workbook folders
    claims_open: bool,
}

impl FolderGrants {
    /// Load the grants, a missing file opens the claims of existing workbook folders
    pub fn load(file: PathBuf) -> Result<FolderGrants, String> {
        let text = match std::fs::read_to_string(&file) {
            Ok(text) => text,
            Err(error) if is_missing(&error) => {
                return Ok(FolderGrants { file, roots: Mutex::new(BTreeSet::new()), claims_open: true })
            }
            Err(error) => return Err(format!("can't read {}: {error}", file.display())),
        };
        let parsed: Value = serde_json::from_str(&text).map_err(|e| format!("{} is no JSON: {e}", file.display()))?;
        let roots = parsed
            .as_array()
            .map(|roots| {
                roots.iter().filter_map(Value::as_str).map(PathBuf::from).filter(|root| root.is_absolute()).collect()
            })
            .unwrap_or_default();
        Ok(FolderGrants { file, roots: Mutex::new(roots), claims_open: false })
    }

    fn roots(&self) -> std::sync::MutexGuard<'_, BTreeSet<PathBuf>> {
        self.roots.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Grant a folder that the user picked
    pub fn grant(&self, folder: &Path) -> Result<(), String> {
        let root = std::fs::canonicalize(folder).map_err(|e| format!("can't grant {}: {e}", folder.display()))?;
        let mut roots = self.roots();
        if roots.insert(root) {
            self.save(&roots)?;
        }
        Ok(())
    }

    /// Grant a workbook folder that the storage registered before the grants existed
    pub fn claim_workbook_folder(&self, folder: &Path) -> Result<bool, String> {
        if !self.claims_open || !folder.is_absolute() {
            return Ok(false);
        }
        let Ok(root) = std::fs::canonicalize(folder) else { return Ok(false) };
        if !WORKBOOK_FILES.iter().any(|file| root.join(file).exists()) {
            return Ok(false);
        }
        let mut roots = self.roots();
        if roots.insert(root) {
            self.save(&roots)?;
        }
        Ok(true)
    }

    /// The real path of a target in a granted folder, None if the target is outside of every granted folder.
    /// Symbolic links are resolved, a link in a granted folder can't lead out of it
    pub fn resolve(&self, target: &Path) -> Result<Option<PathBuf>, String> {
        let real = real_target(&normalize(target))?;
        Ok(self.roots().iter().any(|root| real.starts_with(root)).then_some(real))
    }

    /// Is a real path a granted folder itself?
    pub fn is_root(&self, real: &Path) -> bool {
        self.roots().contains(real)
    }

    fn save(&self, roots: &BTreeSet<PathBuf>) -> Result<(), String> {
        let roots: Vec<String> = roots.iter().map(|root| root.to_string_lossy().into_owned()).collect();
        let text = serde_json::to_string_pretty(&roots).map_err(|e| e.to_string())?;
        if let Some(parent) = self.file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("can't create {}: {e}", parent.display()))?;
        }
        write_atomically(&self.file, text.as_bytes()).map(|_| ()).map_err(|e| format!("can't save the grants: {e}"))
    }
}

/// `..` and `.` of an absolute path resolved without the file system, as `path.resolve` of Node
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

/// The real path of a target that may not exist yet, e.g. a file that is about to be written
fn real_target(target: &Path) -> Result<PathBuf, String> {
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    let mut existing = target.to_path_buf();
    loop {
        match std::fs::canonicalize(&existing) {
            Ok(real) => {
                let mut real = real;
                for name in missing.iter().rev() {
                    real.push(name);
                }
                return Ok(real);
            }
            Err(error) => {
                let parent = existing.parent().map(Path::to_path_buf);
                let (Some(parent), true) = (parent, is_missing(&error)) else {
                    return Err(format!("can't resolve {}: {error}", target.display()));
                };
                // A dangling link is missing too, but writing through it would create its target
                if std::fs::symlink_metadata(&existing).is_ok() {
                    return Err(format!("Rejected dangling link {}", existing.display()));
                }
                match existing.file_name() {
                    Some(name) => missing.push(name.to_os_string()),
                    None => return Err(format!("can't resolve {}", target.display())),
                }
                existing = parent;
            }
        }
    }
}

/// Write a file atomically and durably: a temporary file next to it, synced to the disk and renamed over it. A reader
/// sees the old file or the new one, never a part, and a failed write leaves the old file as it was. The temporary
/// file starts with a dot and ends with `.tmp`, the listings of scripts and attachments never take it for one of
/// theirs. Returns the stamp of the temporary file, which the file keeps when it is renamed: a stamp taken after the
/// rename could be the one of a write of another program in between
pub fn write_atomically(target: &Path, data: &[u8]) -> std::io::Result<FileStamp> {
    let (Some(dir), Some(name)) = (target.parent(), target.file_name()) else {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "no file name"));
    };
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let (file, temporary) = loop {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
        let unique = (u64::from(std::process::id()) << 32) ^ u64::from(nanos) ^ COUNTER.fetch_add(1, Ordering::SeqCst);
        let temporary = dir.join(format!(".{}.{:012x}.tmp", name.to_string_lossy(), unique & 0xffff_ffff_ffff));
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&temporary) {
            Ok(file) => break (file, temporary),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    };
    let written = (|| {
        let mut file = file;
        file.write_all(data)?;
        file.sync_all()?;
        let stamp = FileStamp::of(&file.metadata()?);
        drop(file);
        std::fs::rename(&temporary, target)?;
        Ok(stamp)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    written
}

fn rejected_path() -> String {
    "Rejected filesystem path".into()
}

/// An absolute path without NUL from the arguments of an op
fn require_path(value: Option<&Value>) -> Result<PathBuf, String> {
    match value.and_then(Value::as_str) {
        Some(path) if Path::new(path).is_absolute() && !path.contains('\0') => Ok(PathBuf::from(path)),
        _ => Err(rejected_path()),
    }
}

fn recursive(options: Option<&Value>) -> bool {
    options.and_then(|options| options.get("recursive")).and_then(Value::as_bool).unwrap_or(false)
}

/// `readFile` and `writeFile`, whose bytes go over the bytes route of src/host_bytes.rs beside the JSON
pub fn call_with_bytes(
    grants: &FolderGrants,
    operation: &str,
    args: &Value,
    bytes: Vec<u8>,
) -> Result<Vec<u8>, String> {
    let args = args.as_array().ok_or("Rejected filesystem request")?;
    let target = grants.resolve(&require_path(args.first())?)?.ok_or_else(rejected_path)?;
    let target = target.as_path();
    match operation {
        "readFile" => std::fs::read(target).map_err(io(target)),
        "writeFile" => {
            write_atomically(target, &bytes).map_err(io(target))?;
            Ok(Vec::new())
        }
        _ => Err("Rejected filesystem operation".into()),
    }
}

/// An ISO 8601 time in UTC with milliseconds, `Date.prototype.toISOString`
fn iso_time(metadata: &std::fs::Metadata) -> Value {
    match metadata.modified() {
        Ok(time) => {
            let time: chrono::DateTime<chrono::Utc> = time.into();
            Value::String(time.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        }
        Err(_) => Value::Null,
    }
}

fn io(path: &Path) -> impl Fn(std::io::Error) -> String + '_ {
    move |error| format!("{}: {error}", path.display())
}

/// The op `fs.<operation>` with the arguments of the bridge method, `[path, ...]`
pub fn call(grants: &FolderGrants, operation: &str, args: &Value) -> Result<Value, String> {
    let args = args.as_array().ok_or("Rejected filesystem request")?;
    let Some(target) = grants.resolve(&require_path(args.first())?)? else {
        // Folders that were not granted look missing to the probes, the app shows their workbooks as unreadable
        return match operation {
            "exists" => Ok(json!(false)),
            "fileStamp" => Ok(Value::Null),
            "listFiles" => Ok(json!([])),
            _ => Err(rejected_path()),
        };
    };
    let target = target.as_path();
    match operation {
        "exists" => Ok(json!(std::fs::metadata(target).is_ok())),
        "fileStamp" => match std::fs::metadata(target) {
            Ok(metadata) => Ok(FileStamp::of(&metadata).to_json()),
            Err(error) if is_missing(&error) => Ok(Value::Null),
            Err(error) => Err(io(target)(error)),
        },
        "listFiles" => {
            let entries = match std::fs::read_dir(target) {
                Ok(entries) => entries,
                Err(error) if is_missing(&error) => return Ok(json!([])),
                Err(error) => return Err(io(target)(error)),
            };
            let mut files = Vec::new();
            for entry in entries {
                let entry = entry.map_err(io(target))?;
                if !entry.file_type().map_err(io(target))?.is_file() {
                    continue;
                }
                match std::fs::metadata(entry.path()) {
                    Ok(metadata) => {
                        let FileStamp { size, mtime_ms } = FileStamp::of(&metadata);
                        files.push(
                            json!({ "name": entry.file_name().to_string_lossy(), "size": size, "mtimeMs": mtime_ms }),
                        );
                    }
                    Err(error) if is_missing(&error) => {}
                    Err(error) => return Err(io(target)(error)),
                }
            }
            Ok(Value::Array(files))
        }
        "mkdir" => {
            if recursive(args.get(1)) {
                std::fs::create_dir_all(target).map_err(io(target))?;
            } else {
                std::fs::create_dir(target).map_err(io(target))?;
            }
            Ok(Value::Null)
        }
        "readDir" => {
            let mut out = Vec::new();
            for entry in std::fs::read_dir(target).map_err(io(target))? {
                let entry = entry.map_err(io(target))?;
                let kind = entry.file_type().map_err(io(target))?;
                out.push(json!({
                    "name": entry.file_name().to_string_lossy(),
                    "isFile": kind.is_file(),
                    "isDirectory": kind.is_dir(),
                    "isSymlink": kind.is_symlink(),
                }));
            }
            Ok(Value::Array(out))
        }
        "readTextFile" => {
            let bytes = std::fs::read(target).map_err(io(target))?;
            Ok(Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        }
        "remove" => {
            // The app never deletes a folder the user picked, only what it wrote into it
            if grants.is_root(target) {
                return Err(rejected_path());
            }
            let metadata = std::fs::symlink_metadata(target).map_err(io(target))?;
            if !metadata.is_dir() {
                std::fs::remove_file(target).map_err(io(target))?;
            } else if recursive(args.get(1)) {
                std::fs::remove_dir_all(target).map_err(io(target))?;
            } else {
                return Err(format!("{} is a directory", target.display()));
            }
            Ok(Value::Null)
        }
        "rename" => {
            if grants.is_root(target) {
                return Err(rejected_path());
            }
            let to = match grants.resolve(&require_path(args.get(1))?)? {
                Some(to) if !grants.is_root(&to) => to,
                _ => return Err(rejected_path()),
            };
            std::fs::rename(target, &to).map_err(io(target))?;
            Ok(Value::Null)
        }
        "stat" => {
            let metadata = std::fs::metadata(target).map_err(io(target))?;
            Ok(json!({
                "size": metadata.len(),
                "mtime": iso_time(&metadata),
                "isFile": metadata.is_file(),
                "isDirectory": metadata.is_dir(),
                "isSymlink": metadata.file_type().is_symlink(),
            }))
        }
        // Writes are atomic, a reader of the folder (git, an editor, a sync client) never sees a part of a file
        // The stamp of the write itself, a stamp taken after it could be the one of another program
        "writeTextFile" => match args.get(1) {
            Some(Value::String(text)) => Ok(write_atomically(target, text.as_bytes()).map_err(io(target))?.to_json()),
            _ => Err("Rejected filesystem data".into()),
        },
        _ => Err("Rejected filesystem operation".into()),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A folder of a test, removed when dropped
    pub(crate) struct TempDir(pub PathBuf);

    impl TempDir {
        pub(crate) fn new(prefix: &str) -> TempDir {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let base = std::env::var_os("TEST_TMPDIR").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let dir = base.join(format!(
                "{prefix}-{}-{nanos}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::SeqCst)
            ));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(std::fs::canonicalize(dir).unwrap())
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> =
            std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    }

    #[test]
    fn resolves_only_paths_in_granted_folders() {
        let dir = TempDir::new("dashql-folder-grants");
        let workbook = dir.0.join("workbook");
        std::fs::create_dir_all(workbook.join("scripts")).unwrap();
        let grants = FolderGrants::load(dir.0.join(FOLDER_GRANTS_FILE)).unwrap();
        assert_eq!(grants.resolve(&workbook.join("scripts/1.sql")).unwrap(), None);
        grants.grant(&workbook).unwrap();

        assert_eq!(grants.resolve(&workbook.join("scripts/1.sql")).unwrap(), Some(workbook.join("scripts/1.sql")));
        assert!(grants.resolve(&workbook.join("new/folder/file")).unwrap().is_some());
        assert!(grants.resolve(&workbook).unwrap().is_some());
        assert_eq!(grants.resolve(&workbook.join("../folder-grants.json")).unwrap(), None);
        assert_eq!(grants.resolve(&dir.0.join("workbook-sibling/file")).unwrap(), None);
        assert_eq!(grants.resolve(Path::new("/etc/passwd")).unwrap(), None);
        assert!(grants.is_root(&grants.resolve(&workbook).unwrap().unwrap()));
    }

    #[test]
    fn does_not_follow_links_out_of_a_granted_folder() {
        let dir = TempDir::new("dashql-folder-grants");
        let (workbook, outside) = (dir.0.join("workbook"), dir.0.join("outside"));
        std::fs::create_dir(&workbook).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, workbook.join("link")).unwrap();
        std::os::unix::fs::symlink(outside.join("missing"), workbook.join("dangling")).unwrap();
        let grants = FolderGrants::load(dir.0.join(FOLDER_GRANTS_FILE)).unwrap();
        grants.grant(&workbook).unwrap();
        assert_eq!(grants.resolve(&workbook.join("link/file")).unwrap(), None);
        assert!(grants.resolve(&workbook.join("dangling")).unwrap_err().contains("dangling"));
    }

    #[test]
    fn keeps_the_grants_across_starts() {
        let dir = TempDir::new("dashql-folder-grants");
        let workbook = dir.0.join("workbook");
        std::fs::create_dir(&workbook).unwrap();
        let file = dir.0.join(FOLDER_GRANTS_FILE);
        FolderGrants::load(file.clone()).unwrap().grant(&workbook).unwrap();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(saved, json!([workbook.to_string_lossy()]));
        let reloaded = FolderGrants::load(file).unwrap();
        assert!(reloaded.resolve(&workbook.join("file")).unwrap().is_some());
    }

    #[test]
    fn accepts_claims_of_workbook_folders_only_on_the_first_start() {
        let dir = TempDir::new("dashql-folder-grants");
        let (workbook, legacy, home) = (dir.0.join("workbook"), dir.0.join("legacy"), dir.0.join("home"));
        for folder in [&workbook, &legacy, &home] {
            std::fs::create_dir(folder).unwrap();
        }
        std::fs::write(workbook.join("dashql-workbook.json"), "{}").unwrap();
        std::fs::write(legacy.join("dashql-notebook.json"), "{}").unwrap();
        let file = dir.0.join(FOLDER_GRANTS_FILE);

        let first = FolderGrants::load(file.clone()).unwrap();
        assert!(!first.claim_workbook_folder(&home).unwrap());
        assert!(!first.claim_workbook_folder(&dir.0.join("missing")).unwrap());
        assert!(first.claim_workbook_folder(&workbook).unwrap());
        assert!(first.claim_workbook_folder(&legacy).unwrap());
        assert_eq!(first.resolve(&home.join("file")).unwrap(), None);
        assert!(first.resolve(&legacy.join("file")).unwrap().is_some());

        let second = FolderGrants::load(file).unwrap();
        let other = dir.0.join("other");
        std::fs::create_dir(&other).unwrap();
        std::fs::write(other.join("dashql-workbook.json"), "{}").unwrap();
        assert!(!second.claim_workbook_folder(&other).unwrap());
        assert!(second.resolve(&workbook.join("file")).unwrap().is_some());
    }

    #[test]
    fn writes_replace_a_file_and_leave_no_temporary_file() {
        let dir = TempDir::new("dashql-atomic");
        let target = dir.0.join("dashql-workbook.json");
        write_atomically(&target, b"old").unwrap();
        let stamp = write_atomically(&target, b"new").unwrap();
        write_atomically(&dir.0.join("a.parquet"), &[1, 2, 3]).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "new");
        assert_eq!(std::fs::read(dir.0.join("a.parquet")).unwrap(), vec![1, 2, 3]);
        assert_eq!(names(&dir.0), vec!["a.parquet", "dashql-workbook.json"]);
        assert_eq!(stamp, FileStamp::of(&std::fs::metadata(&target).unwrap()));
    }

    #[test]
    fn a_failed_write_leaves_the_old_file() {
        let dir = TempDir::new("dashql-atomic");
        let target = dir.0.join("a.sql");
        write_atomically(&target, b"select 1").unwrap();
        // A directory can't be replaced by a file
        let sub = dir.0.join("sub");
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(sub.join("x"), "x").unwrap();
        assert!(write_atomically(&sub, b"x").is_err());
        assert!(write_atomically(&dir.0.join("missing/b.sql"), b"x").is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "select 1");
        assert_eq!(names(&dir.0), vec!["a.sql", "sub"]);
    }

    #[test]
    fn the_ops_stay_in_the_granted_folders() {
        let dir = TempDir::new("dashql-fs");
        let workbook = dir.0.join("workbook");
        std::fs::create_dir(&workbook).unwrap();
        let grants = FolderGrants::load(dir.0.join(FOLDER_GRANTS_FILE)).unwrap();
        let path = |p: &Path| Value::String(p.to_string_lossy().into_owned());
        let file = workbook.join("scripts/1.sql");

        // Not granted yet: missing to the probes, refused otherwise
        assert_eq!(call(&grants, "exists", &json!([path(&workbook)])), Ok(json!(false)));
        assert_eq!(call(&grants, "listFiles", &json!([path(&workbook)])), Ok(json!([])));
        assert!(call_with_bytes(&grants, "readFile", &json!([path(&workbook.join("a.bin"))]), Vec::new()).is_err());
        grants.grant(&workbook).unwrap();

        call(&grants, "mkdir", &json!([path(&workbook.join("scripts")), { "recursive": true }])).unwrap();
        let stamp = call(&grants, "writeTextFile", &json!([path(&file), "select 1"])).unwrap();
        assert_eq!(stamp["size"], json!(8));
        assert_eq!(call(&grants, "fileStamp", &json!([path(&file)])).unwrap(), stamp);
        assert_eq!(call(&grants, "readTextFile", &json!([path(&file)])), Ok(json!("select 1")));
        let bin = json!([path(&workbook.join("a.bin"))]);
        assert_eq!(call_with_bytes(&grants, "writeFile", &bin, vec![1, 2, 3]), Ok(Vec::new()));
        assert_eq!(call_with_bytes(&grants, "readFile", &bin, Vec::new()), Ok(vec![1, 2, 3]));
        assert!(call(&grants, "readFile", &bin).is_err(), "bytes go over the bytes route");
        assert!(call_with_bytes(&grants, "readTextFile", &bin, Vec::new()).is_err());
        let listed = call(&grants, "listFiles", &json!([path(&workbook)])).unwrap();
        assert_eq!(listed.as_array().unwrap().len(), 1, "{listed}");
        let stat = call(&grants, "stat", &json!([path(&file)])).unwrap();
        assert_eq!(stat["isFile"], json!(true));
        assert!(stat["mtime"].as_str().unwrap().ends_with('Z'));

        // Relative and NUL paths, the root itself, and targets outside are refused
        assert!(call(&grants, "exists", &json!(["scripts/1.sql"])).is_err());
        assert!(call(&grants, "exists", &json!([format!("{}\0", file.display())])).is_err());
        assert!(call(&grants, "remove", &json!([path(&workbook), { "recursive": true }])).is_err());
        assert!(call(&grants, "rename", &json!([path(&file), path(&dir.0.join("out.sql"))])).is_err());
        assert!(call(&grants, "rename", &json!([path(&workbook), path(&workbook.join("x"))])).is_err());
        assert!(call(&grants, "remove", &json!([path(&workbook.join("scripts"))])).is_err());

        call(&grants, "rename", &json!([path(&file), path(&workbook.join("scripts/2.sql"))])).unwrap();
        call(&grants, "remove", &json!([path(&workbook.join("scripts")), { "recursive": true }])).unwrap();
        assert_eq!(call(&grants, "exists", &json!([path(&workbook.join("scripts"))])), Ok(json!(false)));
        assert!(workbook.exists());
        assert!(call(&grants, "chmod", &json!([path(&file)])).is_err());
    }
}
