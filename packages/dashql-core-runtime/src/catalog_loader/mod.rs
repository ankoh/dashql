//! The catalog loader: the SQL that describes the catalog of a connection, the descriptors and table updates that the
//! answers become, and when to update which catalog.
//!
//! The connector of the connection reads the catalog (`Connector::catalog_update`, `ConnectorCatalogUpdate::read`): an
//! async function that runs queries, asks for a fresh channel and sends HTTP requests over a `CatalogUpdateHost` and
//! returns what to publish, a `CatalogChange`. `CatalogUpdate::run` publishes it into the catalog and knows no
//! connector. The host of an update is the service of the loader over its host, or a fake of the tests. The scheduler (`CatalogLoader`) decides when a catalog is described, refreshed or
//! asked about the relations of executed statements and hands out the updates to start. The connection keeps the state
//! of the updates (`connections::CatalogUpdates`), the host reports every step as a `ConnectionAction`.

pub mod batch;
mod columns;
pub mod hyper;
pub mod information_schema;
pub mod pg_attribute;
pub mod pg_proc;
pub mod prefetched_hyper_functions;
pub mod salesforce;
pub mod scheduler;
pub mod service;
pub mod sql;
pub mod tables;
pub mod trino;

use std::fmt;

use arrow_array::RecordBatch;
use arrow_schema::ArrowError;
use dashql_core::catalog::{CatalogEntryId, CatalogLayer, CatalogVersion};
use futures_util::future::LocalBoxFuture;

use self::batch::publish_prepared;
use self::tables::{descriptor_of_tables, key_of_relation, pack_catalog_table, CatalogTable};
use crate::connections::{
    CatalogUpdateScope, CatalogUpdateTask, CatalogUpdateTaskStatus, CatalogUpdateVariant, ConnectionAction,
    ConnectionChannel, ConnectionState, DetailedError, FunctionDescription, RelationName, Timestamp,
};
use crate::http::{HttpRequest, HttpResponse};
use crate::query::QueryType;
use crate::workbook::CatalogHandle;

pub use batch::{CatalogBatch, CatalogBatchEntry};
pub use scheduler::{CatalogLoader, CatalogLoaderCommand, CatalogLoaderConnection, CatalogSchedule};
pub use service::{CatalogLoaderHost, CatalogLoaderService, FollowedConnection, QueryBatches};

/// The reason of an update whose connection is gone or got another catalog, or that was cancelled
pub const STALE_MESSAGE: &str = "Catalog refresh was cancelled or superseded";

/// The read timeout of the metadata queries of Hyper
pub const CATALOG_QUERY_READ_TIMEOUT_MS: u32 = 60_000;

/// Why an update of a catalog didn't succeed
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CatalogLoadError {
    /// The update was cancelled or superseded, e.g. by a forced refresh or a reset of the connection
    Cancelled(String),
    /// The update failed
    Failed(String),
}

impl CatalogLoadError {
    pub fn cancelled(message: impl Into<String>) -> Self {
        Self::Cancelled(message.into())
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self::Failed(message.into())
    }

    /// The message
    pub fn message(&self) -> &str {
        match self {
            Self::Cancelled(message) | Self::Failed(message) => message,
        }
    }
}

impl fmt::Display for CatalogLoadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for CatalogLoadError {}

impl From<dashql_core::error::Error> for CatalogLoadError {
    fn from(error: dashql_core::error::Error) -> Self {
        Self::Failed(error.what().to_string())
    }
}

impl From<ArrowError> for CatalogLoadError {
    fn from(error: ArrowError) -> Self {
        Self::Failed(error.to_string())
    }
}

/// A metadata query of a catalog update. The host runs it on the connection as a query of the app and registers it
/// with the update (`ConnectionAction::CatalogUpdateRegisterQuery`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogQuery {
    /// The SQL
    pub sql: String,
    /// The kind of the query
    pub query_type: QueryType,
    /// The title of the query
    pub title: String,
    /// Does the query have a read timeout? Its length is the setting `catalog_query_timeout_ms` of the host, without
    /// one the default of the connection applies.
    pub read_timeout: bool,
}

/// The issuer of the metadata queries
pub const CATALOG_QUERY_ISSUER: &str = "Catalog Update";

/// The answer of a query: the result batches, or the message of the error
pub type QueryAnswer = Result<Vec<RecordBatch>, String>;

/// How a catalog update ended
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogUpdateOutcome {
    /// Succeeded, partially succeeded, failed or cancelled
    pub status: CatalogUpdateTaskStatus,
    /// The error of an update that didn't succeed, the databases that failed of a partial one
    pub error: Option<String>,
    /// Did the catalog change?
    pub catalog_changed: bool,
    /// The new text of the function script of the connection, once its descriptor is published. The host sets it,
    /// also if a later step failed.
    pub function_script_text: Option<String>,
}

impl CatalogUpdateOutcome {
    /// An update that was cancelled before it published anything
    pub fn cancelled(reason: String) -> Self {
        Self {
            status: CatalogUpdateTaskStatus::Cancelled,
            error: Some(reason),
            catalog_changed: false,
            function_script_text: None,
        }
    }

    /// The action that finishes the update on its connection
    pub fn connection_action(&self, task_id: u32) -> ConnectionAction {
        let error = self.error.as_deref().map(DetailedError::new);
        ConnectionAction::CatalogUpdateFinished { task_id, status: self.status, error }
    }

    /// Is the new catalog announced, so that scripts that read it are analyzed again?
    pub fn announces(&self) -> bool {
        matches!(self.status, CatalogUpdateTaskStatus::Succeeded | CatalogUpdateTaskStatus::PartiallySucceeded)
    }
}

/// The update of the catalog of a connection by its connector, created by `Connector::catalog_update`
pub trait ConnectorCatalogUpdate: fmt::Debug {
    /// Read the catalog of the connection over the host, what it returns is published. Dropping the future stops the
    /// update.
    fn read<'a>(
        &'a self,
        host: &'a dyn CatalogUpdateHost,
    ) -> LocalBoxFuture<'a, Result<CatalogChange, CatalogLoadError>>;
}

/// The update of a connector whose catalog an update of its scope can't change, e.g. the functions of Trino
#[derive(Debug)]
pub struct UnchangedCatalog;

impl ConnectorCatalogUpdate for UnchangedCatalog {
    fn read<'a>(
        &'a self,
        _host: &'a dyn CatalogUpdateHost,
    ) -> LocalBoxFuture<'a, Result<CatalogChange, CatalogLoadError>> {
        Box::pin(async { Ok(CatalogChange::default()) })
    }
}

/// What an update read and publishes into the catalog of the connection
#[derive(Debug, Clone, Default)]
pub struct CatalogChange {
    /// The functions, none leaves them alone
    pub functions: Option<CatalogFunctions>,
    /// The relations, none leaves them alone
    pub relations: Option<CatalogRelations>,
    /// The error of the databases that failed, they keep the relations they had
    pub partial_error: Option<String>,
}

/// The text of the function script of a connection
#[derive(Debug, Clone)]
pub struct CatalogFunctions {
    pub text: String,
    /// Must the text declare functions? See `CatalogBatchEntry`.
    pub require_functions: bool,
    /// Are they all functions of the engine? See `CatalogBatchEntry`.
    pub functions_complete: bool,
}

/// A change of the relations of a catalog
#[derive(Debug, Clone)]
pub enum CatalogRelations {
    /// The tables are all relations of the connection
    All(Vec<CatalogTable>),
    /// The tables describe the databases in full and the relations, a relation without a table is gone
    Some { databases: Vec<String>, relations: Vec<RelationName>, tables: Vec<CatalogTable> },
}

/// What a running update asks of the loader. The futures are dropped once the update is cancelled.
pub trait CatalogUpdateHost {
    /// Run a metadata query on the connection. Queries may run at the same time.
    fn run_query(&self, query: CatalogQuery) -> LocalBoxFuture<'_, QueryAnswer>;
    /// The channel of the connection with fresh credentials (`ConnectionChannel::fresh`), none if it has none, or the
    /// error of the refresh
    fn fresh_channel(&self) -> LocalBoxFuture<'_, Result<Option<ConnectionChannel>, String>>;
    /// Send the requests at the same time, the responses in their order or the error of a request that got none
    fn fetch(&self, requests: Vec<HttpRequest>) -> LocalBoxFuture<'_, Vec<Result<HttpResponse, String>>>;
    /// Log a warning, e.g. of skipped functions or duplicate columns
    fn warn(&self, warning: &str);
    /// The catalog to publish into, or why the update may not publish, e.g. its connection dropped it
    fn catalog(&self) -> Result<CatalogHandle, CatalogLoadError>;
}

/// An update of the catalog of a connection that began
#[derive(Debug)]
pub struct CatalogUpdate {
    /// The task of the update, the connection registers it (`ConnectionAction::UpdateCatalog`)
    pub task: CatalogUpdateTask,
    /// The version of the catalog when the update began
    version_before: CatalogVersion,
    /// The entries to publish into
    entries: CatalogEntries,
    /// The functions that the host described
    described_functions: Vec<FunctionDescription>,
    /// The update of the connector
    connector: Box<dyn ConnectorCatalogUpdate>,
}

impl CatalogUpdate {
    /// Begin an update of the catalog of a connection: all of it, the relations of executed statements or the functions
    pub fn start(
        connection: &ConnectionState,
        task_id: u32,
        scope: CatalogUpdateScope,
        now: Timestamp,
    ) -> Result<Self, CatalogLoadError> {
        let version_before =
            connection.catalog().try_borrow().map_err(|_| CatalogLoadError::failed("the catalog is in use"))?.version();
        let (variant, relations) = match &scope {
            CatalogUpdateScope::All => (CatalogUpdateVariant::FullCatalogRefresh, Vec::new()),
            CatalogUpdateScope::Relations(relations) => (CatalogUpdateVariant::RelationRefresh, relations.clone()),
            CatalogUpdateScope::Functions => (CatalogUpdateVariant::FunctionRefresh, Vec::new()),
        };
        let task = CatalogUpdateTask { touched_relations: relations, ..CatalogUpdateTask::new(task_id, variant, now) };
        let entries = CatalogEntries {
            relations: connection.relation_entry_id(),
            functions: connection.function_script().map(|script| script.catalog_entry_id()),
        };
        let connector = connection.connector_type().connector().catalog_update(connection.details(), scope, now);
        let described_functions = connection.catalog_updates().described_functions.clone();
        Ok(Self { task, version_before, entries, described_functions, connector })
    }

    /// Read the catalog over the host and publish it. Nothing is published before everything is read, an update whose
    /// future is dropped publishes nothing.
    pub async fn run(self, host: &dyn CatalogUpdateHost) -> CatalogUpdateOutcome {
        let mut outcome = CatalogUpdateOutcome {
            status: CatalogUpdateTaskStatus::Succeeded,
            error: None,
            catalog_changed: false,
            function_script_text: None,
        };
        let published = match self.connector.read(host).await {
            Ok(change) => self.publish(change, host, &mut outcome),
            Err(error) => Err(error),
        };
        (outcome.status, outcome.error) = match published {
            Ok(None) => (CatalogUpdateTaskStatus::Succeeded, None),
            Ok(Some(partial)) => (CatalogUpdateTaskStatus::PartiallySucceeded, Some(partial)),
            Err(CatalogLoadError::Cancelled(message)) => (CatalogUpdateTaskStatus::Cancelled, Some(message)),
            Err(CatalogLoadError::Failed(message)) => (CatalogUpdateTaskStatus::Failed, Some(message)),
        };
        outcome
    }

    /// Publish a change, returns the error of the databases that failed. The functions go first, a failure of the
    /// relations leaves them published.
    fn publish(
        &self,
        change: CatalogChange,
        host: &dyn CatalogUpdateHost,
        outcome: &mut CatalogUpdateOutcome,
    ) -> Result<Option<String>, CatalogLoadError> {
        let CatalogChange { functions, relations, partial_error } = change;
        if functions.is_none() && relations.is_none() {
            return Ok(partial_error);
        }
        // The functions are parsed before the catalog is borrowed
        let functions = match functions {
            Some(CatalogFunctions { text, require_functions, functions_complete }) => {
                let entry_id = self.entries.function_entry()?;
                let entry = CatalogBatchEntry {
                    entry_id,
                    text: text.clone(),
                    require_functions,
                    functions_complete,
                    described_functions: self.described_functions.clone(),
                };
                Some((text, CatalogBatch::new(vec![entry]).prepare()?))
            }
            None => None,
        };
        let catalog = host.catalog()?;
        let mut catalog = catalog.try_borrow_mut().map_err(|_| CatalogLoadError::failed("the catalog is in use"))?;
        let publish = || {
            if let Some((text, prepared)) = functions {
                publish_prepared(&mut catalog, prepared)?;
                outcome.function_script_text = Some(text);
            }
            let (entry_id, layer) = (self.entries.relations, CatalogLayer::CONNECTION);
            match relations {
                Some(CatalogRelations::All(tables)) => {
                    catalog.replace_descriptor(entry_id, layer, descriptor_of_tables(&tables))?
                }
                Some(CatalogRelations::Some { databases, relations, tables }) => {
                    let relations: Vec<_> = relations.iter().map(key_of_relation).collect();
                    let tables = tables.iter().map(pack_catalog_table).collect();
                    catalog.replace_tables(entry_id, layer, &databases, &relations, tables)?
                }
                None => {}
            }
            Ok(partial_error)
        };
        let published = publish();
        outcome.catalog_changed = catalog.version() != self.version_before;
        published
    }
}

/// The catalog entries that an update publishes into
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CatalogEntries {
    /// The descriptor of the relations
    pub relations: CatalogEntryId,
    /// The function script, none once the connection is deleted
    pub functions: Option<CatalogEntryId>,
}

impl CatalogEntries {
    /// The entry of the function script, an error without one
    pub fn function_entry(&self) -> Result<CatalogEntryId, CatalogLoadError> {
        self.functions.ok_or_else(|| CatalogLoadError::failed("the connection has no function script"))
    }
}
