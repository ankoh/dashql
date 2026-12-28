//! The updates of the catalog of a connection: full refreshes, the lookups of the relations that executed statements
//! touched and of the functions, e.g. after an extension installed some.
//!
//! The catalog loader runs the updates, the connection keeps their state.

use dashql_buffers::analyzer::QualifiedTableNameT;

use super::details::Timestamp;

/// The attempts to answer the relations of executed statements before the catalog counts as out of date
pub const MAX_TOUCHED_ATTEMPTS: u32 = 3;
/// The reason of an update that a forced refresh cancelled
pub const SUPERSEDED_MESSAGE: &str = "Superseded by forced catalog refresh";

/// What an update reads of the catalog of a connection
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CatalogUpdateScope {
    /// All of it
    All,
    /// The relations that executed statements touched
    Relations(Vec<RelationName>),
    /// The functions
    Functions,
}

/// The refresh of the whole catalog that a connection asks for
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum CatalogRefreshRequest {
    /// Only if nothing described the connection until the refresh starts
    Missing,
    /// In any case, it supersedes a running update
    Forced,
}

/// How a catalog update ended
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CatalogUpdateTaskStatus {
    Succeeded,
    Failed,
    Cancelled,
    /// Some databases answered, others failed
    PartiallySucceeded,
}

/// A relation that a statement touched, e.g. created or dropped
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RelationName {
    /// The database
    pub database_name: String,
    /// The schema, empty if a statement didn't name one. The connection decides which schema that is, it can be a
    /// temporary schema or one of the search path, so a name without a schema matches every schema.
    pub schema_name: String,
    /// The table, empty for everything in the schema
    pub table_name: String,
}

impl RelationName {
    /// A relation name
    pub fn new(database_name: &str, schema_name: &str, table_name: &str) -> Self {
        Self {
            database_name: database_name.to_string(),
            schema_name: schema_name.to_string(),
            table_name: table_name.to_string(),
        }
    }
}

/// The relation of a table name of the analyzer, a name without a database gets the default database
pub fn read_relation_name(name: &QualifiedTableNameT, default_database: &str) -> RelationName {
    let database_name =
        name.database_name.as_deref().filter(|database| !database.is_empty()).unwrap_or(default_database);
    RelationName::new(
        database_name,
        name.schema_name.as_deref().unwrap_or(""),
        name.table_name.as_deref().unwrap_or(""),
    )
}

/// Merge relation names, every relation once
pub fn merge_relation_names(into: &[RelationName], names: &[RelationName]) -> Vec<RelationName> {
    let mut out = into.to_vec();
    for name in names {
        if !out.contains(name) {
            out.push(name.clone());
        }
    }
    out
}

/// A running catalog update
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogUpdateTask {
    /// The id of the task
    pub task_id: u32,
    /// What the update reads, the relations are pending until it succeeded
    pub scope: CatalogUpdateScope,
    /// Does the update answer that the functions changed? A full refresh and a lookup of the functions read them and
    /// take it when they start.
    pub touched_functions: bool,
}

/// What the host knows of a function that it created on a connection, e.g. from the manifest of an extension: `pg_proc`
/// of the embedded Hyper only has the name of a temporary function
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FunctionDescription {
    pub name: String,
    /// What the function does, empty without a description
    pub description: String,
    pub parameters: Vec<ParameterDescription>,
    /// The type of the result as the user reads it, `table` for a table function
    pub returns: String,
}

/// A parameter of a described function
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParameterDescription {
    pub name: String,
    /// The type as the user reads it
    pub data_type: String,
    /// May a call leave it out?
    pub optional: bool,
    /// What the parameter means, empty without a description
    pub description: String,
}

/// The catalog updates of a connection: the running one and what the connection asks for
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CatalogUpdates {
    /// The update that runs, one at a time
    pub running: Option<CatalogUpdateTask>,
    /// The refresh that the user or the connect requested and that didn't start yet
    pub requested: Option<CatalogRefreshRequest>,
    /// When the last update ended, a lookup that failed waits from then on
    pub last_finished_at: Timestamp,
    /// Does the catalog describe the connection, from a restored file or a full refresh that succeeded? Until then a
    /// connection is described when it comes online, and nothing is saved: a few relations aren't a catalog.
    pub described: bool,
    /// The relations that executed statements created or dropped and that no update has answered yet
    pub touched_relations: Vec<RelationName>,
    /// Did the functions change since an update read them, e.g. an extension installed some? Pending like the
    /// relations of executed statements.
    pub functions_touched: bool,
    /// The functions that the host described when it last changed them, an update of the functions adds what they say to
    /// those that the connection has
    pub described_functions: Vec<FunctionDescription>,
    /// The updates in a row that failed to answer them
    pub touched_failures: u32,
}

impl CatalogUpdates {
    /// Might the catalog miss what executed statements did, since asking the connection failed?
    pub fn is_out_of_date(&self) -> bool {
        self.touched_failures >= MAX_TOUCHED_ATTEMPTS
    }

    /// Is a full refresh running?
    pub fn is_refresh_running(&self) -> bool {
        self.running.as_ref().is_some_and(|task| task.scope == CatalogUpdateScope::All)
    }

    /// The relations that nothing has answered about yet, also those of the running update
    pub fn pending_relations(&self) -> Vec<RelationName> {
        match self.running.as_ref().map(|task| &task.scope) {
            Some(CatalogUpdateScope::Relations(asked)) => merge_relation_names(&self.touched_relations, asked),
            _ => self.touched_relations.clone(),
        }
    }

    /// Request a refresh, a request that isn't forced doesn't take the force back
    pub(crate) fn request(&mut self, request: CatalogRefreshRequest) {
        self.requested = self.requested.max(Some(request));
    }

    /// Record the relations that executed statements touched, false if nothing changed
    pub(crate) fn touch(&mut self, relations: &[RelationName]) -> bool {
        let merged = merge_relation_names(&self.touched_relations, relations);
        let changed = merged != self.touched_relations || self.touched_failures != 0;
        self.touched_relations = merged;
        self.touched_failures = 0;
        changed
    }

    /// Record that the functions changed and all that the host describes now, false if nothing changed
    pub(crate) fn touch_functions(&mut self, described: Vec<FunctionDescription>) -> bool {
        let changed = !self.functions_touched || self.touched_failures != 0 || self.described_functions != described;
        self.described_functions = described;
        self.functions_touched = true;
        self.touched_failures = 0;
        changed
    }

    /// Is there nothing that an update still has to answer: no update runs, no relation and no function is pending?
    pub fn is_up_to_date(&self) -> bool {
        self.touched_relations.is_empty() && !self.functions_touched && self.running.is_none()
    }

    /// Start an update. It takes what it answers, a statement may have touched other relations meanwhile.
    pub(crate) fn start(&mut self, mut task: CatalogUpdateTask) {
        match &task.scope {
            // A full refresh leaves the relations, only the answer about a relation can say that it is gone
            CatalogUpdateScope::All => {
                self.requested = None;
                task.touched_functions = std::mem::take(&mut self.functions_touched);
            }
            CatalogUpdateScope::Relations(asked) => {
                self.touched_relations.retain(|relation| !asked.contains(relation));
            }
            CatalogUpdateScope::Functions => {
                task.touched_functions = std::mem::take(&mut self.functions_touched);
            }
        }
        self.running = Some(task);
    }

    /// Finish the running update, false for another one
    pub(crate) fn finish(&mut self, task_id: u32, status: CatalogUpdateTaskStatus, now: Timestamp) -> bool {
        let Some(task) = self.running.take_if(|task| task.task_id == task_id) else {
            return false;
        };
        self.last_finished_at = now;
        if status == CatalogUpdateTaskStatus::Succeeded {
            self.described |= task.scope == CatalogUpdateScope::All;
            self.touched_failures = 0;
            return true;
        }
        // A cancelled update was superseded or its connection stopped, that is no failure of the connection. A
        // database that failed in a partial update didn't answer about its relations.
        self.functions_touched |= task.touched_functions;
        if let CatalogUpdateScope::Relations(asked) = &task.scope {
            self.touched_relations = merge_relation_names(&self.touched_relations, asked);
        }
        if status != CatalogUpdateTaskStatus::Cancelled && task.scope != CatalogUpdateScope::All {
            self.touched_failures = self.touched_failures.saturating_add(1);
        }
        true
    }
}
