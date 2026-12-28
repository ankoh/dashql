//! The changes of the runtime that the host takes (docs/design/dashql_runtime.md, "Changes and the flush").
//!
//! A service that changes a slice marks it on the platform where it tells the host (`JsPlatform::changed`), and the
//! host takes only the marked slices: `takeChanges` reads them and nothing else, no change rescans the state. A marked
//! slice moves. Its revision is the revision of its object where it has one (a script, a query, a computation, a run,
//! the storage), which tells the objects of a mark that changed from the others, and a new revision otherwise (a
//! connection, a workbook, the lists). The derived view of a workbook moves when the hash of its buffers
//! changed. Nothing is hashed or compared but these, every change site marks.
//!
//! The queries of the history of a connection are marked one by one (`Slice::Query`): a change of a query moves only
//! that query. The history moves its connection, and all its queries are compared when the lists of the history
//! changed, a query that started or finished.
//!
//! No task holds a state while the host runs (the rules of docs/design/dashql_core.md), so every borrow of a take
//! succeeds. One that failed all the same is logged as an error and the host keeps its views, it never panics.

use std::cell::{BorrowError, BorrowMutError, RefCell};
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::hash::{Hash, Hasher};
use std::rc::Rc;

use dashql_core_runtime::compute::types::TableId;
use dashql_core_runtime::host::LogLevel;
use dashql_core_runtime::perf_marks::measure_with;
use dashql_core_runtime::query::{QueryExecutionHistory, QueryId};
use dashql_core_runtime::workbook::{next_revision, RunPlanRequest, Workbook};

use super::{
    ChangeSet, Runtime, SliceChange, SliceId, COMPUTATION, CONNECTION, CONNECTION_LIST, QUERY, ROOT, RUN, SCRIPT,
    STORAGE, WORKBOOK, WORKBOOK_DERIVED, WORKBOOK_LIST,
};

/// A slice that a service changed
#[derive(Clone, Copy, Debug)]
pub(crate) enum Slice<'a> {
    /// The computations, they keep revisions of their own
    Computations,
    /// The view of a connection and the list of the connections
    Connection(&'a str),
    /// The queries of the history of a connection: they are compared if its lists changed
    Queries(&'a str),
    /// A query of the history of a connection, and the queries of the history if its lists changed
    Query(&'a str, QueryId),
    /// A workbook with its scripts, what it derives and the list of the workbooks
    Workbook(&'a str),
    /// The scripts of a workbook
    Scripts(&'a str),
    /// What a workbook derives
    Derived(&'a str),
    /// The list of the workbooks
    WorkbookList,
    /// The view of the storage
    Storage,
    /// The runs of the workbooks
    Runs,
}

/// The slices that changed since the host took the changes
#[derive(Default, Debug)]
pub(crate) struct Dirty {
    computations: bool,
    connections: BTreeSet<String>,
    /// The marked queries by connection, a connection without queries is compared by the lists of its history only
    queries: BTreeMap<String, BTreeSet<QueryId>>,
    workbooks: BTreeSet<String>,
    scripts: BTreeSet<String>,
    derived: BTreeSet<String>,
    workbook_list: bool,
    storage: bool,
    runs: bool,
}

impl Dirty {
    pub fn mark(&mut self, slice: Slice<'_>) {
        match slice {
            Slice::Computations => self.computations = true,
            Slice::Connection(id) => {
                self.connections.insert(id.to_string());
            }
            Slice::Queries(connection_id) => {
                self.queries.entry(connection_id.to_string()).or_default();
            }
            Slice::Query(connection_id, query_id) => {
                self.queries.entry(connection_id.to_string()).or_default().insert(query_id);
            }
            Slice::Workbook(id) => {
                self.workbooks.insert(id.to_string());
            }
            Slice::Scripts(id) => {
                self.scripts.insert(id.to_string());
            }
            Slice::Derived(id) => {
                self.derived.insert(id.to_string());
            }
            Slice::WorkbookList => self.workbook_list = true,
            Slice::Storage => self.storage = true,
            Slice::Runs => self.runs = true,
        }
    }

    /// Is what a workbook derives marked, so the buffers of the last changes may be outdated?
    pub fn derives(&self, workbook_id: &str) -> bool {
        self.workbooks.contains(workbook_id) || self.derived.contains(workbook_id)
    }
}

/// What a workbook derives as the host took it: the buffers with the names that they refer to
pub(crate) struct DerivedParts {
    /// The checked references, the dataflow and the inputs, packed
    pub buffers: [Vec<u8>; 3],
    /// The hash of every buffer, the host compares them instead of the bytes
    pub hashes: [u64; 3],
    /// The keys of the scripts in feed order, the order of the buffers
    pub script_keys: Vec<u32>,
    /// The file names of the scripts in feed order
    pub script_files: Vec<String>,
    /// The file names of the attachments in the order that the references name them
    pub attachments: Vec<String>,
    /// The file names of the attachments whose table parameter has the name of a script
    pub colliding_attachments: Vec<String>,
}

/// The derived view of a workbook that the host has
struct SentDerived {
    parts: Rc<DerivedParts>,
    /// The hash of its buffers
    hash: u64,
}

/// The queries of a history that the host has
#[derive(Default)]
struct SentQueries {
    /// The lists of the history (`snapshot_queries_active_finished`)
    lists: Option<u64>,
    /// The revisions of the queries
    queries: BTreeMap<QueryId, u64>,
}

/// The slices that the host has, with the revisions of the objects that keep one
#[derive(Default)]
pub(crate) struct SentToHost {
    computations: BTreeMap<TableId, u64>,
    connections: BTreeSet<String>,
    queries: BTreeMap<String, SentQueries>,
    workbooks: BTreeSet<String>,
    /// The scripts of every workbook
    scripts: HashMap<String, BTreeMap<u32, u64>>,
    derived: HashMap<String, SentDerived>,
    storage: Option<u64>,
    /// The runs of the workbooks
    runs: BTreeMap<String, u64>,
}

fn change(kind: &str, id: SliceId, revision: Option<u64>) -> SliceChange {
    SliceChange { kind: kind.into(), id, revision }
}

fn text(id: &str) -> SliceId {
    SliceId::Text(id.to_string())
}

/// Report the objects of a kind whose revision the host doesn't have and the ones that are gone. The host then has the
/// current ones.
fn report<K: Ord>(
    kind: &str,
    id: impl Fn(&K) -> SliceId,
    sent: &mut BTreeMap<K, u64>,
    current: BTreeMap<K, u64>,
    changes: &mut Vec<SliceChange>,
) {
    for (key, revision) in &current {
        if sent.get(key) != Some(revision) {
            changes.push(change(kind, id(key), Some(*revision)));
        }
    }
    for key in sent.keys().filter(|key| !current.contains_key(*key)) {
        changes.push(change(kind, id(key), None));
    }
    *sent = current;
}

fn query_slice(id: &QueryId) -> SliceId {
    SliceId::Number(*id)
}

fn script_slice(key: &u32) -> SliceId {
    SliceId::Number(u64::from(*key))
}

/// Derive the buffers of the derived view of a workbook with the names that they refer to, and their hash
pub(crate) fn derive(workbook: &Workbook) -> (Rc<DerivedParts>, u64) {
    measure_with("planner:derive", || workbook.id().to_string(), || derive_buffers(workbook))
}

/// See `derive`
fn derive_buffers(workbook: &Workbook) -> (Rc<DerivedParts>, u64) {
    let buffers = workbook.with_planner(&RunPlanRequest::default(), |request, sessions| {
        [
            crate::pack_reference_check(request, sessions),
            crate::pack_dataflow(request, sessions),
            crate::pack_inputs(&request.scripts.iter().map(|s| s.script).collect::<Vec<_>>()),
        ]
    });
    let scripts = workbook.scripts();
    let hashes = buffers.each_ref().map(|buffer| {
        let mut hasher = DefaultHasher::new();
        buffer.hash(&mut hasher);
        hasher.finish()
    });
    let parts = DerivedParts {
        buffers,
        hashes,
        script_keys: scripts.iter().map(|script| script.key()).collect(),
        script_files: scripts.iter().map(|script| script.file_name().to_string()).collect(),
        attachments: workbook
            .attachments()
            .unwrap_or_default()
            .iter()
            .map(|attachment| attachment.file_name.clone())
            .collect(),
        colliding_attachments: workbook.attachments_named_like_scripts(),
    };
    let mut hasher = DefaultHasher::new();
    (&parts.hashes, &parts.script_keys, &parts.script_files, &parts.attachments, &parts.colliding_attachments)
        .hash(&mut hasher);
    (Rc::new(parts), hasher.finish())
}

impl Runtime {
    /// Take the marked slices and the effects on handles
    pub(crate) fn take(&self) -> Result<ChangeSet, BorrowMutError> {
        let mut sent = self.sent.try_borrow_mut()?;
        let dirty = self.platform.take_dirty();
        let effects = self.platform.take_effects();
        let mut changes = Vec::new();
        let taken = [
            self.take_computations(&dirty, &mut sent, &mut changes),
            self.take_connections(&dirty, &mut sent, &mut changes),
            self.take_workbooks(&dirty, &mut sent, &mut changes),
            self.take_runs(&dirty, &mut sent, &mut changes),
        ];
        if dirty.storage {
            let revision = self.storage.revision();
            if sent.storage.replace(revision) != Some(revision) {
                changes.push(change(STORAGE, text(ROOT), Some(revision)));
            }
        }
        drop(sent);
        for error in taken.into_iter().filter_map(Result::err) {
            self.platform.log_on(
                LogLevel::Error,
                "A task held a state while the host took the changes, the host keeps its views",
                &[("error", &error.to_string()), ("slices", &format!("{dirty:?}"))],
                "runtime",
            );
        }
        Ok(ChangeSet { changes, effects })
    }

    /// The computations by their revisions
    fn take_computations(
        &self,
        dirty: &Dirty,
        sent: &mut SentToHost,
        changes: &mut Vec<SliceChange>,
    ) -> Result<(), BorrowError> {
        if dirty.computations {
            let current = self.computations.try_read(|state| {
                state.computations().map(|(id, computation)| (id, computation.revision())).collect()
            })?;
            report(COMPUTATION, |id| SliceId::Number(*id), &mut sent.computations, current, changes);
        }
        Ok(())
    }

    /// The runs of the workbooks by their revisions
    fn take_runs(
        &self,
        dirty: &Dirty,
        sent: &mut SentToHost,
        changes: &mut Vec<SliceChange>,
    ) -> Result<(), BorrowError> {
        if dirty.runs {
            report(RUN, |id| text(id), &mut sent.runs, self.runs.revisions()?, changes);
        }
        Ok(())
    }

    /// The marked connections and queries, and the list of the connections
    fn take_connections(
        &self,
        dirty: &Dirty,
        sent: &mut SentToHost,
        changes: &mut Vec<SliceChange>,
    ) -> Result<(), BorrowError> {
        let registry = self.connections.registry.try_borrow()?;
        let mut connections = dirty.connections.clone();
        // The queries first: a history whose lists changed moves its connection
        for (connection_id, marked) in &dirty.queries {
            let history = registry.history(connection_id);
            if take_queries(sent, connection_id, history.as_deref(), marked, changes)? {
                connections.insert(connection_id.clone());
            }
        }
        for id in &connections {
            if registry.get(id).is_some() {
                changes.push(change(CONNECTION, text(id), Some(next_revision())));
                sent.connections.insert(id.clone());
                continue;
            }
            // The connection went with the queries of its history
            if sent.connections.remove(id) {
                changes.push(change(CONNECTION, text(id), None));
            }
            let mut queries = sent.queries.remove(id).unwrap_or_default().queries;
            report(QUERY, query_slice, &mut queries, BTreeMap::new(), changes);
        }
        if !dirty.connections.is_empty() {
            changes.push(change(CONNECTION_LIST, text(ROOT), Some(next_revision())));
        }
        Ok(())
    }

    /// The marked workbooks with their scripts and what they derive, and the list of the workbooks
    fn take_workbooks(
        &self,
        dirty: &Dirty,
        sent: &mut SentToHost,
        changes: &mut Vec<SliceChange>,
    ) -> Result<(), BorrowError> {
        let entries = self.workbooks.entries.try_borrow()?;
        let ids: BTreeSet<&String> = dirty.workbooks.iter().chain(&dirty.scripts).chain(&dirty.derived).collect();
        for id in ids {
            let whole = dirty.workbooks.contains(id);
            let Some(entry) = entries.iter().find(|entry| entry.id == *id) else {
                // The workbook went with its scripts and what it derived
                if sent.workbooks.remove(id) {
                    changes.push(change(WORKBOOK, text(id), None));
                }
                let mut scripts = sent.scripts.remove(id).unwrap_or_default();
                report(SCRIPT, script_slice, &mut scripts, BTreeMap::new(), changes);
                if sent.derived.remove(id).is_some() {
                    changes.push(change(WORKBOOK_DERIVED, text(id), None));
                }
                continue;
            };
            let workbook = entry.workbook.try_borrow()?;
            if whole {
                changes.push(change(WORKBOOK, text(id), Some(next_revision())));
                sent.workbooks.insert(id.clone());
            }
            if whole || dirty.scripts.contains(id) {
                let current = workbook.scripts().iter().map(|script| (script.key(), script.revision())).collect();
                report(SCRIPT, script_slice, sent.scripts.entry(id.clone()).or_default(), current, changes);
                self.workbooks.index_scripts(id, &workbook);
            }
            if whole || dirty.derived.contains(id) {
                let (parts, hash) = derive(&workbook);
                let before = sent.derived.insert(id.clone(), SentDerived { parts, hash });
                if before.is_none_or(|before| before.hash != hash) {
                    changes.push(change(WORKBOOK_DERIVED, text(id), Some(next_revision())));
                }
            }
        }
        if dirty.workbook_list || !dirty.workbooks.is_empty() {
            changes.push(change(WORKBOOK_LIST, text(ROOT), Some(next_revision())));
        }
        Ok(())
    }

    /// The derived view of a workbook: the buffers of the last changes unless the workbook changed since. None for a
    /// workbook that is gone.
    pub(crate) fn derived_parts(&self, workbook_id: &str) -> Result<Option<Rc<DerivedParts>>, BorrowError> {
        if !self.platform.dirty(|dirty| dirty.derives(workbook_id)) {
            if let Some(sent) = self.sent.try_borrow()?.derived.get(workbook_id) {
                return Ok(Some(sent.parts.clone()));
            }
        }
        let entries = self.workbooks.entries.try_borrow()?;
        let Some(entry) = entries.iter().find(|entry| entry.id == workbook_id) else { return Ok(None) };
        let workbook = entry.workbook.try_borrow()?;
        Ok(Some(derive(&workbook).0))
    }
}

/// The marked queries of the history of a connection by their revisions, all of them if the lists of the history
/// changed. A history that is gone takes its queries with it. Returns whether the lists changed.
fn take_queries(
    sent: &mut SentToHost,
    connection_id: &str,
    history: Option<&RefCell<QueryExecutionHistory>>,
    marked: &BTreeSet<QueryId>,
    changes: &mut Vec<SliceChange>,
) -> Result<bool, BorrowError> {
    let Some(history) = history else {
        let mut queries = sent.queries.remove(connection_id).unwrap_or_default().queries;
        report(QUERY, query_slice, &mut queries, BTreeMap::new(), changes);
        return Ok(true);
    };
    let history = history.try_borrow()?;
    let sent = sent.queries.entry(connection_id.to_string()).or_default();
    let lists = Some(history.snapshot_queries_active_finished());
    if sent.lists == lists {
        for query in marked.iter().filter_map(|id| history.query(*id)) {
            if sent.queries.insert(query.query_id, query.revision) != Some(query.revision) {
                changes.push(change(QUERY, SliceId::Number(query.query_id), Some(query.revision)));
            }
        }
        return Ok(false);
    }
    let ids = history.active_ids().iter().chain(history.finished_ids());
    let current = ids.filter_map(|id| Some((*id, history.query(*id)?.revision))).collect();
    report(QUERY, query_slice, &mut sent.queries, current, changes);
    sent.lists = lists;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_tell_what_a_workbook_derives() {
        let mut dirty = Dirty::default();
        dirty.mark(Slice::Scripts("w"));
        assert!(!dirty.derives("w"));
        dirty.mark(Slice::Derived("w"));
        dirty.mark(Slice::Workbook("v"));
        assert!(dirty.derives("w") && dirty.derives("v") && !dirty.derives("u"));
        // A query is marked with its connection, the mark of the queries of the connection keeps it
        dirty.mark(Slice::Query("c", 7));
        dirty.mark(Slice::Queries("c"));
        assert_eq!(dirty.queries.get("c").map(|queries| queries.iter().copied().collect::<Vec<_>>()), Some(vec![7]));
    }

    #[test]
    fn a_report_names_the_objects_that_moved_and_the_ones_that_went() {
        let mut sent = BTreeMap::from([(1, 10), (2, 20), (3, 30)]);
        let mut changes = Vec::new();
        report(SCRIPT, script_slice, &mut sent, BTreeMap::from([(1, 10), (2, 21), (4, 40)]), &mut changes);
        let changes: Vec<_> = changes.into_iter().map(|change| (change.id, change.revision)).collect();
        let expected = [(2, Some(21)), (4, Some(40)), (3, None)];
        assert_eq!(changes, expected.map(|(key, revision)| (SliceId::Number(key), revision)));
        assert_eq!(sent, BTreeMap::from([(1, 10), (2, 21), (4, 40)]));
    }
}
