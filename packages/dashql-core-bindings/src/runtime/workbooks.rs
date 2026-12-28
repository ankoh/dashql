//! The workbooks of the runtime (docs/design/dashql_core.md): the scripts of every workbook with their sessions, the
//! index of the workbooks that use a connection, the promotion of the ephemeral workbook and the writes of their
//! changes.
//!
//! A workbook is a workbook of the crate (`dashql_core_runtime::workbook`) that the runtime shares with the runs of it.
//! A method of the workbook changes it in place, its effects go to the persistence of the runtime right away, an ephemeral
//! workbook that got a script is promoted, and the connections learn which workbooks use them. A new catalog of a
//! connection outdates the analyses of the scripts on it. The scripts take the connections of the runtime with their
//! catalogs, an action names a connection by its id.

pub(crate) mod view;

use std::cell::{BorrowError, Cell, OnceCell, RefCell};
use std::collections::{BTreeSet, HashMap};
use std::rc::{Rc, Weak};

use dashql_buffers::editor::{EditorEventT, EditorOffsetUnit};
use dashql_core::error::{Error, Result};
use dashql_core_runtime::host::{Host, LogLevel};
use dashql_core_runtime::names::free_workbook_name;
use dashql_core_runtime::visible_scripts::{ScriptAnalyses, VisibleScripts};
use dashql_core_runtime::workbook::{
    next_revision, EditorUpdateId, ScriptConnection, ScriptKey, StoredScript, Workbook, WorkbookChange, WorkbookEffect,
    WorkbookScript as Script,
};
use dashql_core_storage::storage::{WriteResult, WriteTask};
use dashql_core_storage::workbook_format::data::DriveLink;
use serde_json::{json, Map, Value};

use super::changes::Slice;
use super::connections::Connections;
use super::persistence::{CreatedWorkbook, WorkbookStorage};
use super::results;
use super::runs::Runs;
use crate::host::JsPlatform;
use crate::runtime::storage::restore_view::RestoredInvalidWorkbook;
use crate::views::JsonValue;
use view::{DriveFileState, WorkbookAttachmentView, WorkbookListEntry, WorkbookListView, WorkbookView};

/// The target of the log messages of the workbooks
const LOG_TARGET: &str = "workbook_scripts";

impl ScriptAnalyses for Workbooks {
    fn outdated(&self, key: u32) -> bool {
        let Ok(Some((_, workbook))) = self.of_script(key) else { return false };
        let Ok(workbook) = workbook.try_borrow() else { return false };
        workbook.script(key).is_some_and(Script::is_analysis_outdated)
    }

    fn analyze(&self, key: u32) {
        let Ok(Some((workbook_id, _))) = self.of_script(key) else { return };
        if let Err(error) = self.analyze_outdated_script(&workbook_id, key) {
            self.log(
                LogLevel::Warn,
                "Failed to analyze an outdated script",
                &[("workbookId", &workbook_id), ("error", error.what())],
            );
        }
    }
}

/// The key of the editor update of a script: the generation of its session and the serial of the update. The serial
/// is unique across the scripts of the runtime, a script that moved to another session never shows a key of the one it
/// replaced. None without an update.
pub(crate) fn editor_update_key(script: &Script) -> Option<String> {
    script.editor_update().map(|_| format!("{}:{}", script.session_generation(), script.editor_update_serial()))
}

/// The update that a key of `editor_update_key` names, none for a malformed key
fn editor_update_id(key: &str) -> Option<EditorUpdateId> {
    let (generation, serial) = key.split_once(':')?;
    Some(EditorUpdateId { session_generation: generation.parse().ok()?, serial: serial.parse().ok()? })
}

/// What a change of a workbook changed: the script of an editor event or other scripts, with what the workbook derives
/// if `derives`, or the workbook as a whole, its scripts, its names and its connections
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ChangedPart {
    Editor { derives: bool },
    Scripts { derives: bool },
    Workbook,
}

impl ChangedPart {
    /// Does the change move what the workbook derives? The keys of the stored results come from the plan too.
    fn derives(self) -> bool {
        match self {
            ChangedPart::Editor { derives } | ChangedPart::Scripts { derives } => derives,
            ChangedPart::Workbook => true,
        }
    }
}

/// What a change did to a workbook
#[derive(Default)]
pub(crate) struct AppliedChange {
    /// Did it change the workbook?
    pub changed: bool,
    /// The key of the script that it created
    pub created: Option<ScriptKey>,
}

/// The workbooks whose derived view waits until the typing pauses
struct PendingDerives {
    platform: JsPlatform,
    workbooks: BTreeSet<String>,
    /// Counts the restarts of the pause, a timer of an earlier one does nothing
    generation: u64,
}

/// A workbook of the runtime
pub(crate) struct WorkbookEntry {
    pub id: String,
    /// The workbook, shared with its runs
    pub workbook: Rc<RefCell<Workbook>>,
    /// The metadata of the workbook file, e.g. the file that it was created from. Whether the workbook is ephemeral is
    /// that of the workbook.
    pub metadata: Value,
}

/// A new workbook
pub(crate) struct NewWorkbook {
    pub workbook_id: Option<String>,
    /// The connection of its first script
    pub connection_id: String,
    pub name: Option<String>,
    pub ephemeral: bool,
    /// The file name the workbook is created from, e.g. the short name of its connector
    pub original_file_name: Option<String>,
}

/// A script as storage holds it, by the id of its connection
#[derive(Clone)]
pub(crate) struct StoredScriptRef {
    pub name: String,
    pub sql: String,
    pub connection_id: String,
    pub unresolved_connection_id: Option<String>,
}

/// The workbooks of a runtime
pub(crate) struct Workbooks {
    pub platform: JsPlatform,
    pub connections: Rc<Connections>,
    /// Where the workbooks are kept, nothing on a platform without storage
    pub persistence: WorkbookStorage,
    /// The workbooks in the order they were registered
    pub entries: RefCell<Vec<WorkbookEntry>>,
    /// The workbook of a script by its key. A lookup checks the entry and searches the workbooks when it is gone.
    pub script_index: RefCell<HashMap<u32, String>>,
    /// The workbooks that were refused a load, they can only be deleted
    pub invalid: RefCell<Vec<RestoredInvalidWorkbook>>,
    /// Changes with the list of the invalid workbooks
    pub invalid_revision: Cell<u64>,
    /// The runs of the workbooks, they hold the workbooks, which know them weakly. `Runs::new` sets them.
    pub runs: OnceCell<Weak<Runs>>,
    /// The scripts that the editors show, their outdated analyses run on their own
    pub visible: VisibleScripts<JsPlatform>,
    /// The workbooks whose derived view follows the typing once it paused
    pending_derives: Rc<RefCell<PendingDerives>>,
}

impl Workbooks {
    pub fn new(platform: JsPlatform, connections: Rc<Connections>, persistence: WorkbookStorage) -> Rc<Self> {
        let workbooks = Rc::new(Workbooks {
            visible: VisibleScripts::new(platform.clone(), platform.settings().background_analysis_delay_ms),
            pending_derives: Rc::new(RefCell::new(PendingDerives {
                platform: platform.clone(),
                workbooks: BTreeSet::new(),
                generation: 0,
            })),
            platform,
            connections: connections.clone(),
            persistence,
            entries: RefCell::new(Vec::new()),
            script_index: RefCell::new(HashMap::new()),
            invalid: RefCell::new(Vec::new()),
            invalid_revision: Cell::new(0),
            runs: OnceCell::new(),
        });
        let scripts: std::rc::Weak<dyn ScriptAnalyses> = Rc::downgrade(&(workbooks.clone() as Rc<dyn ScriptAnalyses>));
        workbooks.visible.set_scripts(scripts);
        let _ = connections.workbooks.set(Rc::downgrade(&workbooks));
        workbooks
    }

    /// The runs of the workbooks, none once the runtime is destroyed
    fn runs(&self) -> Option<Rc<Runs>> {
        self.runs.get()?.upgrade()
    }

    /// The offset unit of the editors of the workbooks
    pub fn offset_unit() -> EditorOffsetUnit {
        EditorOffsetUnit::UTF16_CODE_UNITS
    }

    fn log(&self, level: LogLevel, message: &str, details: &[(&str, &str)]) {
        self.platform.log_on(level, message, details, LOG_TARGET);
    }

    /// A workbook by id
    pub fn get(&self, workbook_id: &str) -> Option<Rc<RefCell<Workbook>>> {
        self.entries.borrow().iter().find(|entry| entry.id == workbook_id).map(|entry| entry.workbook.clone())
    }

    /// The workbook that holds a script, by the index of the scripts
    pub fn of_script(&self, key: u32) -> std::result::Result<Option<(String, Rc<RefCell<Workbook>>)>, BorrowError> {
        let entries = self.entries.try_borrow()?;
        let indexed = self.script_index.borrow().get(&key).cloned();
        // The indexed workbook first, a script that it no longer holds is searched in all
        for entry in entries.iter().filter(|entry| indexed.as_ref() == Some(&entry.id)).chain(entries.iter()) {
            if entry.workbook.try_borrow()?.script(key).is_some() {
                self.script_index.borrow_mut().insert(key, entry.id.clone());
                return Ok(Some((entry.id.clone(), entry.workbook.clone())));
            }
        }
        Ok(None)
    }

    /// Index the scripts of a workbook by their keys
    pub fn index_scripts(&self, workbook_id: &str, workbook: &Workbook) {
        let mut index = self.script_index.borrow_mut();
        for script in workbook.scripts() {
            if index.get(&script.key()).is_none_or(|held| held != workbook_id) {
                index.insert(script.key(), workbook_id.to_string());
            }
        }
    }

    /// The connection of the scripts on a connection of the runtime, with its catalog
    pub fn script_connection(&self, connection_id: &str) -> Result<Rc<ScriptConnection>> {
        let registry = self.connections.registry.borrow();
        let connection = registry
            .get(connection_id)
            .ok_or_else(|| Error::invalid_argument(format!("no connection registered with id {connection_id}")))?;
        let state = connection.state.borrow();
        Ok(state.script_connection().clone())
    }

    /// Tell the connections which workbooks use them, e.g. a connection that a workbook uses is never deleted
    pub fn sync_references(&self) {
        let mut references: Vec<(String, Vec<String>)> = Vec::new();
        for entry in self.entries.borrow().iter() {
            let Ok(workbook) = entry.workbook.try_borrow() else { continue };
            for connection_id in workbook.connection_ids() {
                match references.iter_mut().find(|(id, _)| *id == connection_id) {
                    Some((_, workbooks)) => workbooks.push(entry.id.clone()),
                    None => references.push((connection_id, vec![entry.id.clone()])),
                }
            }
        }
        let changed = self.connections.registry.borrow_mut().set_references(references);
        for connection_id in &changed {
            self.platform.mark(Slice::Connection(connection_id));
        }
        if !changed.is_empty() {
            self.platform.signal(true);
        }
    }

    /// The names that a new workbook can't take, the ephemeral workbook gives up its name
    fn taken_names(&self, except: &str) -> Vec<String> {
        self.entries
            .borrow()
            .iter()
            .filter(|entry| entry.id != except)
            .filter_map(|entry| {
                entry.workbook.try_borrow().ok().filter(|w| !w.ephemeral()).and_then(|w| w.name().map(str::to_string))
            })
            .collect()
    }

    /// Change a workbook with one of its methods: its effects are written, an ephemeral workbook with scripts is
    /// promoted and the connections learn the workbooks that use them. A failed change leaves the workbook as it was,
    /// but for the scripts that analyzed on the way, e.g. before a rewrite of references, which show their analyses.
    pub fn change(
        &self,
        workbook_id: &str,
        change: impl FnOnce(&mut Workbook) -> Result<WorkbookChange>,
    ) -> Result<AppliedChange> {
        self.change_part(workbook_id, ChangedPart::Workbook, change)
    }

    /// Analyze a script of a workbook if its analysis is outdated
    pub fn analyze_outdated_script(&self, workbook_id: &str, key: ScriptKey) -> Result<AppliedChange> {
        self.change_part(workbook_id, ChangedPart::Scripts { derives: true }, |workbook| {
            workbook.analyze_outdated_script(key)
        })
    }

    /// Change a part of a workbook, e.g. only what its scripts show, and publish the change only for that part
    pub fn change_part(
        &self,
        workbook_id: &str,
        changed: ChangedPart,
        change: impl FnOnce(&mut Workbook) -> Result<WorkbookChange>,
    ) -> Result<AppliedChange> {
        let workbook = self
            .get(workbook_id)
            .ok_or_else(|| Error::invalid_argument(format!("no workbook registered with id {workbook_id}")))?;
        let change =
            change(&mut *workbook.try_borrow_mut().map_err(|_| Error::invalid_argument("the workbook is busy"))?);
        match change {
            Ok(change) => {
                let created = change.created;
                Ok(AppliedChange { changed: self.publish_change(workbook_id, &workbook, change, changed), created })
            }
            Err(error) => {
                self.platform.mark(Slice::Scripts(workbook_id));
                self.mark_published(workbook_id, &workbook);
                Err(error)
            }
        }
    }

    /// Apply an event of the editor of a script of a session generation and return the packed update for the editor
    /// with its key: the update of the change, or the one that the script holds now. `known` is the key of the update
    /// that the editor holds. None for a script that holds another session.
    pub fn apply_editor_event(
        &self,
        workbook_id: &str,
        key: u32,
        generation: u64,
        event: EditorEventT,
        known: Option<&str>,
    ) -> Result<Option<(Vec<u8>, String)>> {
        let workbook = self
            .get(workbook_id)
            .ok_or_else(|| Error::invalid_argument(format!("no workbook registered with id {workbook_id}")))?;
        let (change, update, update_key, derives) = {
            let mut held = workbook.try_borrow_mut().map_err(|_| Error::invalid_argument("the workbook is busy"))?;
            if held.script(key).is_none_or(|script| script.session_generation() != generation) {
                return Ok(None);
            }
            let before = analysis_key(&held, key);
            let known = known.and_then(editor_update_id);
            let change = held.apply_editor_event(key, event, known)?;
            let script = held.script(key);
            let update = match &change.editor_update {
                Some(update) => finish!(update),
                None => {
                    script.and_then(|script| script.editor_update()).map(|update| finish!(update)).unwrap_or_default()
                }
            };
            // The update of the change is the state of the script, the one that it holds or an equal one
            let update_key = script.and_then(editor_update_key).unwrap_or_default();
            // A move of the cursor leaves the text and the analysis, the workbook derives nothing new
            let derives = before.is_none() || before != analysis_key(&held, key);
            (change, update, update_key, derives)
        };
        self.publish_change(workbook_id, &workbook, change, ChangedPart::Editor { derives });
        Ok(Some((update, update_key)))
    }

    /// A run changed a workbook: the effects are written and its scripts changed, with what the workbook derives if the
    /// run analyzed scripts
    pub fn publish_run_changes(&self, workbook_id: &str, effects: Vec<WorkbookEffect>, analyzed: bool) {
        let Some(workbook) = self.get(workbook_id) else { return };
        let change = WorkbookChange { changed: true, effects, editor_update: None, created: None };
        self.publish_change(workbook_id, &workbook, change, ChangedPart::Scripts { derives: analyzed });
    }

    /// Write the effects of a change, mark what changed and tell the host. A change of scripts marks them and what the
    /// workbook derives if it `derives`, an editor event marks what the workbook derives once the typing paused; a
    /// change of the workbook marks it as a whole, promotes it and tells the connections which workbooks use them. The
    /// scripts of the other workbooks on a catalog that the scripts changed are outdated, the runs look up the stored
    /// results of the workbook again, and the outdated scripts that the editors show analyze.
    fn publish_change(
        &self,
        workbook_id: &str,
        workbook: &Rc<RefCell<Workbook>>,
        change: WorkbookChange,
        changed: ChangedPart,
    ) -> bool {
        let mut moved = change.changed;
        self.write_effects(workbook_id, change.effects);
        match changed {
            ChangedPart::Editor { derives } => {
                self.platform.mark(Slice::Scripts(workbook_id));
                if derives {
                    self.derive_after_pause(workbook_id);
                }
            }
            ChangedPart::Scripts { derives } => {
                self.platform.mark(Slice::Scripts(workbook_id));
                if derives {
                    self.pending_derives.borrow_mut().workbooks.remove(workbook_id);
                    self.platform.mark(Slice::Derived(workbook_id));
                }
            }
            ChangedPart::Workbook => {
                self.pending_derives.borrow_mut().workbooks.remove(workbook_id);
                self.platform.mark(Slice::Workbook(workbook_id));
                let taken = self.taken_names(workbook_id);
                let promoted = workbook
                    .try_borrow_mut()
                    .ok()
                    .and_then(|mut workbook| workbook.promote(taken.iter().map(String::as_str)));
                if let Some(effect) = promoted {
                    moved = true;
                    self.write_effects(workbook_id, vec![effect]);
                }
                self.sync_references();
            }
        }
        self.mark_published(workbook_id, workbook);
        if moved {
            self.platform.signal(true);
            // The stored results follow what the workbook derives, their keys come from its plan. The files that a query
            // or a run wrote look the workbook up on their own.
            if changed.derives() {
                if let Some(runs) = self.runs() {
                    runs.check_stored_results(&[workbook_id.to_string()]);
                }
            }
            // The outdated scripts that the editors show analyze again
            self.visible.changed();
        }
        moved
    }

    /// Mark what a workbook derives once the typing paused for a while. The planner runs over every script of the
    /// workbook, a keystroke leaves it to the pause and costs the same with any number of scripts. Every keystroke
    /// restarts the pause.
    fn derive_after_pause(&self, workbook_id: &str) {
        let generation = {
            let mut pending = self.pending_derives.borrow_mut();
            pending.workbooks.insert(workbook_id.to_string());
            pending.generation += 1;
            pending.generation
        };
        let sleep = self.platform.sleep(self.platform.settings().background_analysis_delay_ms);
        let pending: Weak<RefCell<PendingDerives>> = Rc::downgrade(&self.pending_derives);
        self.platform.spawn(Box::pin(async move {
            sleep.await;
            let Some(pending) = pending.upgrade() else { return };
            let (platform, workbooks) = {
                let Ok(mut pending) = pending.try_borrow_mut() else { return };
                if pending.generation != generation {
                    return;
                }
                (pending.platform.clone(), std::mem::take(&mut pending.workbooks))
            };
            for workbook_id in &workbooks {
                platform.mark(Slice::Derived(workbook_id));
            }
            if !workbooks.is_empty() {
                platform.signal(false);
            }
        }));
    }

    /// Outdate the analyses of the scripts of the other workbooks on the connections whose catalogs the scripts of a
    /// workbook changed: all workbooks on a connection share its catalog
    fn mark_published(&self, workbook_id: &str, workbook: &Rc<RefCell<Workbook>>) {
        let published = workbook.try_borrow_mut().map(|mut workbook| workbook.take_published()).unwrap_or_default();
        for connection_id in published {
            let others: Vec<String> = self
                .connections
                .registry
                .borrow()
                .workbooks_of(&connection_id)
                .iter()
                .filter(|id| id.as_str() != workbook_id)
                .cloned()
                .collect();
            for other in others {
                if let Err(error) = self.outdate_scripts(&other, &connection_id) {
                    self.log(
                        LogLevel::Warn,
                        "Failed to outdate the scripts of a workbook on a changed catalog",
                        &[("workbookId", &other), ("error", error.what())],
                    );
                }
            }
        }
    }

    /// The profile of a connection changed: the visualizations of the scripts on it compile again and their workbooks
    /// derive again
    pub fn connection_profile_changed(&self, connection_id: &str) {
        let ids: Vec<String> = self.connections.registry.borrow().workbooks_of(connection_id).to_vec();
        for workbook_id in ids {
            let changed = self.change(&workbook_id, |workbook| workbook.connection_profile_changed(connection_id));
            if let Err(error) = changed {
                self.log(
                    LogLevel::Warn,
                    "Failed to follow the profile of a connection",
                    &[("connectionId", connection_id), ("workbookId", &workbook_id), ("error", error.what())],
                );
            }
        }
    }

    /// Rename an attachment of a workbook (`Workbook::rename_attachment`) and write the rename of its file at once.
    /// Returns the new file name with the write of the rename (none in memory, the file is renamed there at once), none
    /// if the name is unchanged or no plain file name. A
    /// refused rename changes nothing and writes nothing.
    pub fn rename_attachment(
        &self,
        workbook_id: &str,
        file_name: &str,
        name: &str,
    ) -> Result<Option<(String, Option<WriteResult>)>> {
        let workbook = self
            .get(workbook_id)
            .ok_or_else(|| Error::invalid_argument(format!("no workbook registered with id {workbook_id}")))?;
        let change = workbook
            .try_borrow_mut()
            .map_err(|_| Error::invalid_argument("the workbook is busy"))?
            .rename_attachment(file_name, name);
        let mut change = match change {
            Ok(change) => change,
            Err(error) => {
                self.platform.mark(Slice::Scripts(workbook_id));
                self.mark_published(workbook_id, &workbook);
                return Err(error);
            }
        };
        let rename = change
            .effects
            .iter()
            .position(|effect| matches!(effect, WorkbookEffect::RenameDataFile { .. }))
            .map(|index| change.effects.remove(index));
        let write = match rename {
            Some(WorkbookEffect::RenameDataFile { from, to }) => {
                Some((to.clone(), self.persistence.rename_data_file(workbook_id, from, to)))
            }
            _ => None,
        };
        self.publish_change(workbook_id, &workbook, change, ChangedPart::Workbook);
        Ok(write)
    }

    /// Detach an attachment of a workbook (`Workbook::detach_attachment`) and write the deletion of its file at
    /// once. Returns whether the workbook had the attachment, with the write of the deletion (none in memory, the file
    /// is released there at once). A refused detach changes nothing and writes nothing.
    pub fn detach_attachment(&self, workbook_id: &str, file_name: &str) -> Result<Option<Option<WriteResult>>> {
        let workbook = self
            .get(workbook_id)
            .ok_or_else(|| Error::invalid_argument(format!("no workbook registered with id {workbook_id}")))?;
        let change = workbook
            .try_borrow_mut()
            .map_err(|_| Error::invalid_argument("the workbook is busy"))?
            .detach_attachment(file_name);
        let mut change = match change {
            Ok(change) => change,
            Err(error) => {
                self.platform.mark(Slice::Scripts(workbook_id));
                self.mark_published(workbook_id, &workbook);
                return Err(error);
            }
        };
        let deletion = change
            .effects
            .iter()
            .position(|effect| matches!(effect, WorkbookEffect::DeleteDataFile { .. }))
            .map(|index| change.effects.remove(index));
        let write = match deletion {
            Some(WorkbookEffect::DeleteDataFile { file_name }) => {
                Some(self.persistence.delete_data_file(workbook_id, file_name))
            }
            _ => None,
        };
        self.publish_change(workbook_id, &workbook, change, ChangedPart::Workbook);
        Ok(write)
    }

    /// Schedule the writes of the effects of an action, in order. Nothing is written without storage.
    pub fn write_effects(&self, workbook_id: &str, effects: Vec<WorkbookEffect>) {
        results::follow_effects(&self.platform, workbook_id, &effects);
        self.persistence.workbook_effects(workbook_id, effects);
    }

    /// Create a workbook without scripts on a connection and write it, returns its id
    pub fn create(&self, new: NewWorkbook) -> Result<String> {
        let workbook_id = match new.workbook_id {
            Some(id) => id,
            None => self.platform.random_uuid().map_err(|e| Error::invalid_argument(e.message().to_string()))?,
        };
        if self.get(&workbook_id).is_some() {
            return Err(Error::invalid_argument(format!("a workbook with id {workbook_id} exists already")));
        }
        let connection = self.script_connection(&new.connection_id)?;
        let mut workbook = Workbook::new(&workbook_id, new.name.clone(), Some(connection.clone()), Self::offset_unit());
        workbook.set_ephemeral(new.ephemeral);
        let mut metadata = Map::new();
        metadata.insert("originType".into(), json!("LOCAL"));
        metadata.insert("originalFileName".into(), json!(new.original_file_name.clone().unwrap_or_default()));
        metadata.insert("originalHttpUrl".into(), json!(""));
        let list = workbook.script_list();
        self.entries.borrow_mut().push(WorkbookEntry {
            id: workbook_id.clone(),
            workbook: Rc::new(RefCell::new(workbook)),
            metadata: Value::Object(metadata),
        });

        // The workbook file right away, then its script list. The later writes of the workbook file wait for it.
        self.persistence.create_workbook(CreatedWorkbook {
            workbook_id: workbook_id.clone(),
            name: new.name,
            connection: (connection.connection_id.clone(), connection.params()),
            ephemeral: new.ephemeral,
            original_file_name: new.original_file_name,
        });
        self.write_effects(&workbook_id, vec![WorkbookEffect::WriteScriptList(list)]);
        self.sync_references();
        self.platform.changed(Slice::Workbook(&workbook_id), true);
        Ok(workbook_id)
    }

    /// Link a workbook to the file in a drive that it was saved to, none forgets the file
    pub fn set_drive_link(&self, workbook_id: &str, link: Option<DriveLink>) -> Result<AppliedChange> {
        {
            let mut entries = self.entries.borrow_mut();
            let entry = entries
                .iter_mut()
                .find(|entry| entry.id == workbook_id)
                .ok_or_else(|| Error::invalid_argument(format!("no workbook registered with id {workbook_id}")))?;
            if !entry.metadata.is_object() {
                entry.metadata = Value::Object(Map::new());
            }
            if let Some(metadata) = entry.metadata.as_object_mut() {
                match &link {
                    Some(link) => metadata.insert("drive".into(), link.to_json()),
                    None => metadata.remove("drive"),
                };
            }
        }
        self.persistence.write(WriteTask::WriteWorkbookDriveLink { workbook_id: workbook_id.to_string(), link }, 0.0);
        self.platform.changed(Slice::Workbook(workbook_id), true);
        Ok(AppliedChange { changed: true, created: None })
    }

    /// The workbook that is saved to a file in a drive, and whether the file changed since
    pub fn drive_file(&self, file: &DriveLink) -> DriveFileState {
        let entries = self.entries.borrow();
        let linked = entries.iter().find_map(|entry| {
            let link = DriveLink::from_json(entry.metadata.get("drive")?)?;
            link.same_file(file).then(|| (entry.id.clone(), link))
        });
        match linked {
            Some((id, link)) => DriveFileState { workbook_id: Some(id), changed: link.revision != file.revision },
            None => DriveFileState::default(),
        }
    }

    /// Take a workbook that the restore created. A workbook with the same id is replaced.
    pub fn adopt(&self, workbook: Workbook, metadata: Value) {
        let id = workbook.id().to_string();
        let entry = WorkbookEntry { id: id.clone(), workbook: Rc::new(RefCell::new(workbook)), metadata };
        let replaced = {
            let mut entries = self.entries.borrow_mut();
            match entries.iter_mut().find(|held| held.id == id) {
                Some(held) => Some(std::mem::replace(held, entry)),
                None => {
                    entries.push(entry);
                    None
                }
            }
        };
        // The scripts of a replaced workbook leave the catalogs of their connections
        let replaced = replaced.map(drop).is_some();
        self.platform.changed(Slice::Workbook(&id), true);
        if replaced {
            self.removed(&id);
        }
    }

    /// A workbook was deleted or replaced: the services that keep state of it forget it, e.g. its run, and so does the
    /// persistence, e.g. the files of its attachments in memory
    fn removed(&self, workbook_id: &str) {
        self.persistence.forget_workbook(workbook_id);
        if let Some(runs) = self.runs() {
            runs.forget(workbook_id);
        }
    }

    /// Drop a workbook, its scripts leave the catalogs of their connections. The computations of the results of its
    /// queries go with it, the queries stay in the histories of their connections. Its files stay.
    pub fn delete(&self, workbook_id: &str) -> bool {
        let queries = self
            .connections
            .registry
            .try_borrow()
            .map(|registry| registry.workbook_queries(workbook_id))
            .unwrap_or_default();
        for query_id in queries {
            self.connections.delete_computation_of(query_id);
        }
        let removed = {
            let mut entries = self.entries.borrow_mut();
            let position = entries.iter().position(|entry| entry.id == workbook_id);
            position.map(|position| entries.remove(position))
        };
        let deleted = removed.is_some();
        drop(removed);
        if deleted {
            if let Ok(mut index) = self.script_index.try_borrow_mut() {
                index.retain(|_, held| held != workbook_id);
            }
            self.sync_references();
            self.platform.changed(Slice::Workbook(workbook_id), true);
            self.removed(workbook_id);
        }
        deleted
    }

    /// Forget an invalid workbook, e.g. once its files were deleted
    pub fn forget_invalid(&self, workbook_id: &str) {
        let mut invalid = self.invalid.borrow_mut();
        let before = invalid.len();
        invalid.retain(|workbook| workbook.workbook_id != workbook_id);
        if invalid.len() != before {
            self.invalid_revision.set(next_revision());
            drop(invalid);
            self.platform.changed(Slice::WorkbookList, true);
        }
    }

    /// Set the invalid workbooks of a restore
    pub fn set_invalid(&self, invalid: Vec<RestoredInvalidWorkbook>) {
        *self.invalid.borrow_mut() = invalid;
        self.invalid_revision.set(next_revision());
        self.platform.changed(Slice::WorkbookList, true);
    }

    /// The scripts that storage holds, with the connections of the runtime
    pub fn stored_scripts(&self, scripts: Vec<StoredScriptRef>) -> Result<Vec<StoredScript>> {
        scripts
            .into_iter()
            .map(|script| {
                Ok(StoredScript {
                    connection: self.script_connection(&script.connection_id)?,
                    name: script.name,
                    sql: script.sql,
                    unresolved_connection_id: script.unresolved_connection_id,
                })
            })
            .collect()
    }

    /// Replace the scripts of a workbook with the ones that storage holds, e.g. after the files changed outside the app.
    /// Writes nothing back. Returns whether anything changed.
    pub fn replace_from_storage(&self, workbook_id: &str, scripts: Vec<StoredScriptRef>) -> Result<bool> {
        let workbook = self
            .get(workbook_id)
            .ok_or_else(|| Error::invalid_argument(format!("no workbook registered with id {workbook_id}")))?;
        let stored = self.stored_scripts(scripts)?;
        let replaced = workbook
            .try_borrow_mut()
            .map_err(|_| Error::invalid_argument("the workbook is busy"))?
            .replace_from_storage(stored);
        // A failure is reported once the workbook is whole again, it may have changed the workbook. Nothing is written
        // back.
        if replaced.as_ref().map_or(true, |changed| *changed) {
            self.publish_change(
                workbook_id,
                &workbook,
                WorkbookChange { changed: true, effects: Vec::new(), editor_update: None, created: None },
                ChangedPart::Workbook,
            );
        }
        replaced
    }

    /// The catalog of a connection changed, the scripts of a workbook on it are outdated. What the workbook derives
    /// follows once they analyze again.
    fn outdate_scripts(&self, workbook_id: &str, connection_id: &str) -> Result<AppliedChange> {
        self.change_part(workbook_id, ChangedPart::Scripts { derives: false }, |workbook| {
            workbook.catalog_did_update(connection_id)
        })
    }

    /// A new catalog of a connection: the scripts on it analyze again
    pub fn catalog_did_update(&self, connection_id: &str) {
        let ids: Vec<String> = self.connections.registry.borrow().workbooks_of(connection_id).to_vec();
        for workbook_id in ids {
            if let Err(error) = self.outdate_scripts(&workbook_id, connection_id) {
                self.log(
                    LogLevel::Error,
                    "Connection script action failed",
                    &[("connectionId", connection_id), ("workbookId", &workbook_id), ("error", error.what())],
                );
            }
        }
    }

    /// The view of a workbook, none without it
    pub fn view(&self, workbook_id: &str) -> std::result::Result<Option<WorkbookView>, BorrowError> {
        let entries = self.entries.try_borrow()?;
        let Some(entry) = entries.iter().find(|entry| entry.id == workbook_id) else { return Ok(None) };
        let workbook = entry.workbook.try_borrow()?;
        Ok(Some(workbook_view(entry, &workbook)))
    }

    /// The view of the list of the workbooks
    pub fn list_view(&self) -> std::result::Result<WorkbookListView, BorrowError> {
        let entries = self.entries.try_borrow()?;
        let mut workbooks = Vec::with_capacity(entries.len());
        let mut names = Vec::new();
        for entry in entries.iter() {
            let workbook = entry.workbook.try_borrow()?;
            if !workbook.ephemeral() {
                names.extend(workbook.name().map(str::to_string));
            }
            workbooks.push(WorkbookListEntry {
                workbook_id: entry.id.clone(),
                name: workbook.name().map(str::to_string),
                ephemeral: workbook.ephemeral(),
            });
        }
        let next_workbook_name = free_workbook_name(names.iter().map(String::as_str));
        let invalid_workbooks = self.invalid.try_borrow()?.clone();
        Ok(WorkbookListView { workbooks, invalid_workbooks, next_workbook_name })
    }
}

/// What the derived view of a workbook reads of a script: the version of its text and the analysis that it holds. None
/// for a script that is gone or a session that is busy.
fn analysis_key(workbook: &Workbook, key: u32) -> Option<(u64, u64)> {
    let script = workbook.script(key)?;
    let text_version = script.session().try_borrow().ok()?.text_version();
    Some((text_version, script.analysis_serial()))
}

/// The view of a workbook of an entry
pub(crate) fn workbook_view(entry: &WorkbookEntry, workbook: &Workbook) -> WorkbookView {
    let mut metadata = match &entry.metadata {
        Value::Object(metadata) => metadata.clone(),
        _ => Map::new(),
    };
    metadata.remove("ephemeral");
    if workbook.ephemeral() {
        metadata.insert("ephemeral".into(), Value::Bool(true));
    }
    let scripts = workbook.scripts();
    WorkbookView {
        workbook_id: entry.id.clone(),
        name: workbook.name().map(str::to_string),
        default_view: workbook.default_view().map(str::to_string),
        workbook_metadata: JsonValue(Value::Object(metadata)),
        ephemeral: workbook.ephemeral(),
        pending_connection_id: workbook.pending_connection().map(|c| c.connection_id.clone()),
        attachments: workbook
            .attachments()
            .map(|attachments| attachments.iter().map(WorkbookAttachmentView::from).collect()),
        script_keys: scripts.iter().map(|script| script.key()).collect(),
        script_order: scripts.iter().map(|script| script.file_name().to_string()).collect(),
        script_connections: scripts.iter().map(|script| script.connection().connection_id.clone()).collect(),
        connection_ids: workbook.connection_ids(),
        next_script_connection_id: workbook
            .new_script_connection(None)
            .map(|connection| connection.connection_id.clone()),
    }
}
