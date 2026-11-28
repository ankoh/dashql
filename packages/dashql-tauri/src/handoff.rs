//! The handoff of the storage from the Electron app (docs/wip/tauri_migration.md, phase 3).
//!
//! Before the Electron app installs this app, its page copies the files of its storage root into
//! `<userData>/handoff/` and writes the marker `complete.json` last (packages/dashql-native/src/handoff.ts). The
//! folder of the user data of Electron is the data folder of this app. The first start of the page reads the marker
//! and the files and copies them into its own root (packages/dashql/src/platform/storage/storage_handoff.ts), then
//! the host renames the folder: the next start imports nothing. Which files go and whether to import are decided by the
//! core, the host only reads below the folder.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::Value;

/// The folder of the handoff in the data folder
pub const HANDOFF_FOLDER: &str = "handoff";
/// The folder after the import, kept until the user removes it
pub const IMPORTED_FOLDER: &str = "handoff-imported";
/// The marker of a complete handoff, written last
pub const HANDOFF_MARKER: &str = "complete.json";
/// The most bytes of one read, the page reads in chunks of 16 MiB
const MAX_READ_BYTES: u64 = 64 << 20;

/// The handoff folder in the data folder
pub struct Handoff {
    data_dir: PathBuf,
}

/// Is a path below the folder safe to read: relative, without empty, `.` or `..` names, without a backslash
fn is_handoff_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains('\\')
        && !path.contains('\0')
        && path != HANDOFF_MARKER
        && path.split('/').all(|name| !name.is_empty() && name != "." && name != "..")
}

impl Handoff {
    pub fn new(data_dir: PathBuf) -> Self {
        Self { data_dir }
    }

    fn folder(&self) -> PathBuf {
        self.data_dir.join(HANDOFF_FOLDER)
    }

    /// The text of the marker, None without a complete handoff
    pub fn read_marker(&self) -> Result<Option<String>, String> {
        let marker = self.folder().join(HANDOFF_MARKER);
        match std::fs::read_to_string(&marker) {
            Ok(text) => Ok(Some(text)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("{}: {error}", marker.display())),
        }
    }

    /// `length` bytes of a file of the handoff from `offset`
    pub fn read_file(&self, path: &str, offset: u64, length: u64) -> Result<Vec<u8>, String> {
        if !is_handoff_path(path) {
            return Err("Rejected a handoff path".into());
        }
        if length > MAX_READ_BYTES {
            return Err(format!("Rejected a read of {length} bytes"));
        }
        let mut target = self.folder();
        target.extend(path.split('/'));
        // A link would lead out of the folder
        let metadata = std::fs::symlink_metadata(&target).map_err(io(&target))?;
        if !metadata.is_file() {
            return Err(format!("{} is no file", target.display()));
        }
        let mut file = std::fs::File::open(&target).map_err(io(&target))?;
        file.seek(SeekFrom::Start(offset)).map_err(io(&target))?;
        let mut bytes = Vec::with_capacity(length as usize);
        file.take(length).read_to_end(&mut bytes).map_err(io(&target))?;
        if bytes.len() as u64 != length {
            return Err(format!("{} ends before {}", target.display(), offset + length));
        }
        Ok(bytes)
    }

    /// Keep the folder as imported: `handoff-imported`, or `handoff-imported-<n>` beside an earlier one
    pub fn finish(&self) -> Result<PathBuf, String> {
        let folder = self.folder();
        let target = (1..)
            .map(|n| {
                self.data_dir.join(if n == 1 { IMPORTED_FOLDER.to_string() } else { format!("{IMPORTED_FOLDER}-{n}") })
            })
            .find(|candidate| !candidate.exists())
            .unwrap_or_default();
        std::fs::rename(&folder, &target).map_err(io(&folder))?;
        Ok(target)
    }

    /// The ops `handoff.readMarker` and `handoff.finish`
    pub fn call(&self, operation: &str) -> Result<Value, String> {
        match operation {
            "readMarker" => Ok(self.read_marker()?.map(Value::String).unwrap_or(Value::Null)),
            "finish" => {
                self.finish()?;
                Ok(Value::Null)
            }
            _ => Err(format!("unknown op handoff.{operation}")),
        }
    }

    /// The op `handoff.readFile` of the bytes route, `[path, offset, length]`
    pub fn call_read_file(&self, args: &Value) -> Result<Vec<u8>, String> {
        let path = args.get(0).and_then(Value::as_str).ok_or("handoff.readFile needs a path")?;
        let offset = args.get(1).and_then(Value::as_u64).ok_or("handoff.readFile needs an offset")?;
        let length = args.get(2).and_then(Value::as_u64).ok_or("handoff.readFile needs a length")?;
        self.read_file(path, offset, length)
    }
}

fn io(path: &Path) -> impl Fn(std::io::Error) -> String + '_ {
    move |error| format!("{}: {error}", path.display())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn data_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dashql-handoff-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(HANDOFF_FOLDER)).unwrap();
        dir
    }

    #[test]
    fn reads_the_marker_and_the_files_in_chunks() {
        let dir = data_dir("read");
        let handoff = Handoff::new(dir.clone());
        assert_eq!(handoff.call("readMarker"), Ok(Value::Null));
        std::fs::create_dir_all(dir.join("handoff/workbooks/a")).unwrap();
        std::fs::write(dir.join("handoff/workbooks/a/q.sql"), "select 1").unwrap();
        std::fs::write(dir.join("handoff/complete.json"), "{}").unwrap();
        assert_eq!(handoff.call("readMarker"), Ok(json!("{}")));
        assert_eq!(handoff.call_read_file(&json!(["workbooks/a/q.sql", 0, 3])), Ok(b"sel".to_vec()));
        assert_eq!(handoff.call_read_file(&json!(["workbooks/a/q.sql", 3, 5])), Ok(b"ect 1".to_vec()));
        assert_eq!(handoff.call_read_file(&json!(["workbooks/a/q.sql", 8, 0])), Ok(Vec::new()));
        assert!(handoff.call_read_file(&json!(["workbooks/a/q.sql", 6, 5])).unwrap_err().contains("ends before"));
        assert!(handoff.call_read_file(&json!(["workbooks/a", 0, 1])).unwrap_err().contains("no file"));
        assert!(handoff.call_read_file(&json!(["workbooks/a/q.sql", 0, MAX_READ_BYTES + 1])).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_nothing_outside_of_the_folder() {
        let dir = data_dir("outside");
        let handoff = Handoff::new(dir.clone());
        std::fs::write(dir.join("folder-grants.json"), "[]").unwrap();
        for path in ["../folder-grants.json", "/etc/passwd", "a//b", "./a", "a\\b", "", HANDOFF_MARKER] {
            assert!(!is_handoff_path(path), "{path}");
            assert!(handoff.read_file(path, 0, 1).unwrap_err().contains("path"), "{path}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.join("folder-grants.json"), dir.join("handoff/link")).unwrap();
            assert!(handoff.read_file("link", 0, 2).unwrap_err().contains("no file"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn keeps_the_imported_folder_beside_earlier_ones() {
        let dir = data_dir("finish");
        let handoff = Handoff::new(dir.clone());
        std::fs::write(dir.join("handoff/complete.json"), "{}").unwrap();
        assert_eq!(handoff.finish(), Ok(dir.join(IMPORTED_FOLDER)));
        assert_eq!(handoff.call("readMarker"), Ok(Value::Null));
        std::fs::create_dir_all(dir.join(HANDOFF_FOLDER)).unwrap();
        assert_eq!(handoff.finish(), Ok(dir.join(format!("{IMPORTED_FOLDER}-2"))));
        assert!(dir.join("handoff-imported/complete.json").exists());
        assert!(handoff.finish().is_err());
        assert!(handoff.call("unknown").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
