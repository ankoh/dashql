//! The stored results of the scripts of the workbooks over the results of the platform (docs/design/workbook_results.md).
//!
//! The platform lists, reads, writes, moves and removes the Parquet files of `workbooks/<id>/results/`. These functions
//! decide with `workbook_format::results` of the storage: the names of new files, which file is the result of a script,
//! which files are garbage, and that a script keeps one file. Every function is best-effort where its caller doesn't
//! need the outcome: a failure of the platform is logged, the results are a convenience.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use dashql_core_runtime::host::{Host, HostError, LogLevel};
use dashql_core_runtime::workbook::WorkbookEffect;
use dashql_core_storage::workbook_format::results::{
    files_of_script, imported_result_file_name, result_file_name, sort_result_files, transient_result_file_name,
    Generations, ResultListing, StoredResult,
};

use crate::host::JsPlatform;

/// The target of the log messages of the stored results
pub(crate) const LOG_TARGET: &str = "workbook_results";

/// The results of a workbook: the result of each script and the garbage. `scripts` are the file names of the scripts
/// of the workbook, none keeps the files of every script.
pub(crate) async fn listing(
    platform: &JsPlatform,
    workbook_id: &str,
    scripts: Option<&[String]>,
) -> Result<ResultListing, HostError> {
    let files = platform.results_files(workbook_id).await?;
    let scripts: Option<Vec<&str>> = scripts.map(|scripts| scripts.iter().map(String::as_str).collect());
    Ok(sort_result_files(&files, scripts.as_deref(), platform.now()))
}

/// Remove the garbage of a listing that nobody reads, the files that are read stay for a later listing
pub(crate) async fn remove_garbage(platform: &JsPlatform, workbook_id: &str, listing: &ResultListing) {
    for name in &listing.garbage {
        if let Err(error) = platform.results_remove(workbook_id, name).await {
            platform.log_on(
                LogLevel::Warn,
                "Failed to remove a file of the results",
                &[("workbookId", workbook_id), ("file", name), ("error", error.message())],
                LOG_TARGET,
            );
        }
    }
}

/// The files of the results that are read or written, by workbook and name. Only one window of the app uses the storage
/// (`AppOwnership`), so its runtime knows every reader. Clones share the files.
#[derive(Clone, Default)]
pub(crate) struct ResultPins(Rc<RefCell<PinnedFiles>>);

#[derive(Default)]
struct PinnedFiles {
    /// How often each file is pinned
    pinned: HashMap<(String, String), u32>,
    /// The files that were moved or removed, a listing that began before still names them. New files have new names.
    removed: HashSet<(String, String)>,
}

/// Keeps a file of the results from being moved or removed until it is dropped
pub(crate) struct ResultPin {
    pins: ResultPins,
    file: (String, String),
}

impl Drop for ResultPin {
    fn drop(&mut self) {
        // Nothing holds the files longer than one of the functions below
        let Ok(mut files) = self.pins.0.try_borrow_mut() else { return };
        if let Some(count) = files.pinned.get_mut(&self.file) {
            *count -= 1;
            if *count == 0 {
                files.pinned.remove(&self.file);
            }
        }
    }
}

impl ResultPins {
    /// Pin a file, none if it was moved or removed
    pub fn pin(&self, workbook_id: &str, name: &str) -> Option<ResultPin> {
        let file = (workbook_id.to_string(), name.to_string());
        let mut files = self.0.borrow_mut();
        if files.removed.contains(&file) {
            return None;
        }
        *files.pinned.entry(file.clone()).or_default() += 1;
        Some(ResultPin { pins: self.clone(), file })
    }

    /// Pin a file that is about to be written, an imported file may have the name of a file that was removed
    pub fn pin_new(&self, workbook_id: &str, name: &str) -> Option<ResultPin> {
        self.keep(workbook_id, name);
        self.pin(workbook_id, name)
    }

    /// Take a file away from the readers that come later, false if it is pinned and stays
    pub fn begin_removal(&self, workbook_id: &str, name: &str) -> bool {
        let file = (workbook_id.to_string(), name.to_string());
        let mut files = self.0.borrow_mut();
        !files.pinned.contains_key(&file) && {
            files.removed.insert(file);
            true
        }
    }

    /// A file is there, e.g. since its removal failed
    pub fn keep(&self, workbook_id: &str, name: &str) {
        self.0.borrow_mut().removed.remove(&(workbook_id.to_string(), name.to_string()));
    }
}

/// The result of a script, its file is pinned until the pin is dropped. None if the script has none, or if its file was
/// removed during the listing.
pub(crate) async fn pin_result(
    platform: &JsPlatform,
    workbook_id: &str,
    script: &str,
) -> Result<Option<(ResultPin, StoredResult)>, HostError> {
    let Some(result) = listing(platform, workbook_id, None).await?.result(script).cloned() else {
        return Ok(None);
    };
    Ok(platform.result_pins().pin(workbook_id, &result.file.name).map(|pin| (pin, result)))
}

thread_local! {
    /// The generations of the new files of the module, in the order they are named
    static GENERATIONS: RefCell<Generations> = RefCell::new(Generations::default());
}

/// The name of a new file of the result of a script, none if the script name makes no file name. Its generation sorts
/// after the generations of the files named before it.
pub(crate) fn new_file_name(platform: &JsPlatform, script: &str, key: &str) -> Result<Option<String>, HostError> {
    Ok(result_file_name(script, key, &new_generation(platform)?))
}

/// The name of a new file of an imported result of a script, with the generation of the archive or a new one
pub(crate) fn new_imported_file_name(
    platform: &JsPlatform,
    script: &str,
    key: &str,
    generation: Option<&str>,
) -> Result<Option<String>, HostError> {
    let generation = match generation {
        Some(generation) => generation.to_string(),
        None => new_generation(platform)?,
    };
    Ok(imported_result_file_name(script, key, &generation))
}

/// A new generation, after the generations of the files named before it
fn new_generation(platform: &JsPlatform) -> Result<String, HostError> {
    let uuid = platform.random_uuid()?;
    let digits: String = uuid.chars().filter(char::is_ascii_hexdigit).take(8).collect();
    let random = u32::from_str_radix(&digits, 16).unwrap_or_default();
    Ok(GENERATIONS.with(|generations| generations.borrow_mut().next(platform.now(), random)))
}

/// The name of a new transient file
pub(crate) fn new_transient_file_name(platform: &JsPlatform) -> Result<String, HostError> {
    Ok(transient_result_file_name(&platform.random_uuid()?))
}

/// Remove the files of a script, e.g. of one that ran to its end without a result. Files that are read stay, the next
/// listing removes them.
pub(crate) async fn remove_files_of_script(
    platform: &JsPlatform,
    workbook_id: &str,
    script: &str,
) -> Result<(), HostError> {
    let files = platform.results_files(workbook_id).await?;
    for name in files_of_script(&files, script) {
        platform.results_remove(workbook_id, name).await?;
    }
    Ok(())
}

/// A script was renamed: its file follows it under a new generation. A file that is read stays where it is, the next
/// listing removes it with the older files of the old name and the script runs again.
pub(crate) async fn rename_script(
    platform: &JsPlatform,
    workbook_id: &str,
    from: &str,
    to: &str,
) -> Result<(), HostError> {
    let current = listing(platform, workbook_id, None).await?;
    let Some(file) = current.result(from).map(|result| &result.file) else { return Ok(()) };
    // An imported result stays one
    let name = match file.origin {
        Some(_) => new_imported_file_name(platform, to, &file.key, None)?,
        None => new_file_name(platform, to, &file.key)?,
    };
    let Some(name) = name else {
        platform.results_remove(workbook_id, &file.name).await?;
        return Ok(());
    };
    if !platform.results_move(workbook_id, &file.name, &name).await? {
        platform.log_on(
            LogLevel::Info,
            "The result of a renamed script is read, it stays until the next listing",
            &[("workbookId", workbook_id), ("from", from), ("to", to)],
            LOG_TARGET,
        );
    }
    Ok(())
}

/// The files of the results follow the effects of an action of a workbook: a renamed script takes its file with it.
/// Nothing without stored results. The files of a deleted script, the older files of a renamed one and a file that a
/// rename left behind, e.g. one that was read, are files of no script or older files of a script: the next listing
/// removes them.
pub(crate) fn follow_effects(platform: &JsPlatform, workbook_id: &str, effects: &[WorkbookEffect]) {
    if !platform.has_results() {
        return;
    }
    for effect in effects {
        let WorkbookEffect::RenameScript { from, to } = effect.clone() else { continue };
        let (platform, workbook_id) = (platform.clone(), workbook_id.to_string());
        platform.clone().spawn(Box::pin(async move {
            if let Err(error) = rename_script(&platform, &workbook_id, &from, &to).await {
                platform.log_on(
                    LogLevel::Warn,
                    "Failed to rename the result of a script",
                    &[("workbookId", workbook_id.as_str()), ("error", error.message())],
                    LOG_TARGET,
                );
            }
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pinned_file_stays_until_its_last_pin_is_dropped() {
        let pins = ResultPins::default();
        let first = pins.pin("w", "a.parquet");
        let second = pins.clone().pin("w", "a.parquet");
        assert!(first.is_some() && second.is_some());
        assert!(!pins.begin_removal("w", "a.parquet"));
        // The other files, and those of other workbooks, are free
        assert!(pins.begin_removal("w", "b.parquet"));
        assert!(pins.begin_removal("v", "a.parquet"));
        drop(first);
        assert!(!pins.begin_removal("w", "a.parquet"));
        drop(second);
        assert!(pins.begin_removal("w", "a.parquet"));
    }

    #[test]
    fn a_file_that_is_removed_can_not_be_pinned_until_it_is_written_again() {
        let pins = ResultPins::default();
        assert!(pins.begin_removal("w", "a.parquet"));
        // A listing that began before the removal still names the file
        assert!(pins.pin("w", "a.parquet").is_none());
        // An import writes a file of the same name
        let written = pins.pin_new("w", "a.parquet");
        assert!(written.is_some());
        assert!(!pins.begin_removal("w", "a.parquet"));
        drop(written);
        assert!(pins.pin("w", "a.parquet").is_some());
        // A removal that failed leaves the file
        assert!(pins.begin_removal("w", "a.parquet"));
        pins.keep("w", "a.parquet");
        assert!(pins.pin("w", "a.parquet").is_some());
    }
}
