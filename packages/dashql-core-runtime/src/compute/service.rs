//! The tasks of the computations as services on a compute host.
//!
//! `ComputeService` owns the computations and runs their tasks on the compute database of the host: a run creates the
//! table of its data frame from the SQL of its plan, reads it back, finishes the plan and hands the result to its
//! computation. The analysis of a result is a sequence of tasks: the import of the result with row numbers, the
//! statistics, the system columns, then the summary of every ordinal and string column.
//!
//! The tables stay with the host, result data never enters the module: the host imports a result by its handle and
//! keeps the numbered result as the table of the computation (`ComputeHost::import_table`), and keeps the rows that a
//! filter, an ordering or a search read under a new handle (`ComputeHost::query_table`). The system columns stay in
//! their data frame, the filters and the summaries read them there. A run reads only the small tables that it parses,
//! the statistics, the bins and the frequent values of a summary and the count of a selection, and hands them over
//! (`ComputeHost::register_table`).
//!
//! A computation holds its tables, a task that runs the ones that it reads and the one that it creates. The host
//! releases a table once its last holder is gone (`release_queue`): the queue is taken after every change, every task
//! and every analysis, in `tell_host`.
//!
//! Every run can be cancelled: a computation that is dropped or replaced cancels its runs, a new search the run of the
//! search before it, `cancel_run` a run by its id, the stop token of an analysis the runs of its computation. A
//! cancelled run drops its future and tells the host to abort its calls, its task ends cancelled. A task whose call the
//! host cancelled (`HostError::is_cancelled`) ends cancelled too.
//!
//! The state sits behind a `RefCell` that is borrowed neither across an await nor while the host is called.

use std::cell::{BorrowError, RefCell};
use std::collections::BTreeMap;
use std::future::Future;
use std::rc::Rc;
use std::sync::Arc;

use arrow_schema::SchemaRef;

use crate::handles::{Handle, HandleEffect};
use dashql_core::error::{Error, Result};

use crate::host::signal::Notify;
use crate::host::{HostError, LogLevel};
use crate::http::CancellationToken;

use super::cross_filters::CrossFilters;
use super::host::{ComputeContext, ComputeHost, KeptTable, RunId, TableShape};
use super::release_queue::{DataFrame, ReleaseQueue};
use super::tasks::analyze_table::{
    column_aggregation_tasks, start_table_analysis, system_columns_task, table_aggregation_task, AnalyzeTableOptions,
    TableAnalysisStart,
};
use super::tasks::column_aggregation::{
    plan_column_aggregation, plan_filtered_column_aggregation, ColumnAggregateResult,
};
use super::tasks::data_search::{
    build_column_search_sql, collect_searchable_result_columns, parse_column_search_matches, plan_data_search,
    DATA_SEARCH_ROW_FIELD,
};
use super::tasks::result_table::ResultTable;
use super::tasks::row_window::{plan_row_window, RowWindow, WindowRows};
use super::tasks::system_columns::plan_system_columns;
use super::tasks::table_aggregation::plan_table_aggregation;
use super::tasks::table_filtering::plan_table_filtering;
use super::tasks::table_ordering::plan_table_ordering;
use super::tasks::{
    copy_data_frame_to_parquet_sql, data_frame_table_name, preview_data_frame_sql, TableStats, TaskQuery,
};
use super::types::{
    same_ordering, ArrowTable, ColumnAggregate, ColumnAggregationTask, ColumnGroup, ColumnSummary,
    ColumnSummaryAnalysis, DataFrameId, DataSearchTask, FilteredColumnAggregate, FilteredColumnAggregationTask,
    OrderByConstraint, OrderingTable, SystemColumnsTask, TableAggregation, TableAggregationTask, TableFilteringTask,
    TableId, TableOrderingTask, TaskStatus, Timestamp,
};
use super::{ComputationState, ComputationTask, SearchKind, TableComputation};
use crate::catalog_loader::sql::quote_identifier;

/// The title of the import of a result
const IMPORT_TITLE: &str = "Table import";
/// The title of the read of the first rows of a result
const PREVIEW_TITLE: &str = "Result preview";
/// The title of the read of a window of the rows of a result
const ROWS_TITLE: &str = "Result rows";
/// The title of the copy of a result into a Parquet file
const PARQUET_TITLE: &str = "Result Parquet export";

/// A piece of work of a computation that runs on the host and that can be cancelled
struct Run {
    /// The computation
    table_id: TableId,
    kind: RunKind,
    /// Cancels the run
    cancel: CancellationToken,
}

/// What a run runs for
#[derive(Clone, Copy, PartialEq)]
enum RunKind {
    /// The rows of the result, the import or a read of them. The stop of an analysis doesn't cancel it.
    Rows,
    /// A search of the columns, with its request
    ColumnSearch(u64),
    /// A search of the data
    DataSearch,
    /// The count of the selected rows for the summary of a column
    SelectionCount(u32),
    /// Another task
    Task,
}

thread_local! {
    /// The next id of a data frame, an Arrow table or a run. The services of a thread share it: the tables
    /// of their data frames are named by id, and services may share a compute database.
    static NEXT_ID: std::cell::Cell<u64> = const { std::cell::Cell::new(1) };
}

struct Inner {
    state: ComputationState,
    /// The running runs
    runs: BTreeMap<RunId, Run>,
    /// The analyses that run, by table. An analysis is known by the data frame of its import, so that an older analysis
    /// of the table that ends lets the newer one be.
    analyses: BTreeMap<TableId, DataFrameId>,
}

impl Inner {
    fn allocate(&mut self) -> u64 {
        NEXT_ID.with(|next| {
            let id = next.get();
            next.set(id.saturating_add(1));
            id
        })
    }

    /// Does a run of a kind run for a computation?
    fn runs(&self, table_id: TableId, kind: RunKind) -> bool {
        self.runs.values().any(|run| run.table_id == table_id && run.kind == kind)
    }

    /// Remove the runs that match, `cancel_runs` cancels them once the state is not borrowed any more
    fn take_runs(&mut self, matches: impl Fn(&Run) -> bool) -> Vec<(RunId, Run)> {
        let ids: Vec<RunId> = self.runs.iter().filter(|(_, run)| matches(run)).map(|(id, _)| *id).collect();
        ids.into_iter().filter_map(|id| self.runs.remove(&id).map(|run| (id, run))).collect()
    }
}

struct Shared<H: ComputeHost> {
    host: H,
    inner: RefCell<Inner>,
    /// The tables that the host still has to release, `tell_host` does
    releases: ReleaseQueue,
    /// An analysis imported its result or ended, the reads of the rows that wait for it look again
    analyzed: Notify,
}

/// What a run needs of its computation
struct ComputationInfo {
    connection_id: Option<String>,
    client_context: Option<String>,
    /// The schema of the table of the computation
    schema: SchemaRef,
}

/// The computations with the service that runs their tasks, see the module
pub struct ComputeService<H: ComputeHost> {
    shared: Rc<Shared<H>>,
}

impl<H: ComputeHost> Clone for ComputeService<H> {
    fn clone(&self) -> Self {
        Self { shared: self.shared.clone() }
    }
}

impl<H: ComputeHost> ComputeService<H> {
    /// A service without computations
    pub fn new(host: H) -> Self {
        let inner = Inner { state: ComputationState::default(), runs: BTreeMap::new(), analyses: BTreeMap::new() };
        let shared =
            Shared { host, inner: RefCell::new(inner), releases: ReleaseQueue::default(), analyzed: Notify::default() };
        Self { shared: Rc::new(shared) }
    }

    pub fn host(&self) -> &H {
        &self.shared.host
    }

    /// Read the state
    pub fn read<R>(&self, read: impl FnOnce(&ComputationState) -> R) -> R {
        read(&self.shared.inner.borrow().state)
    }

    /// Read the state for the host, an error while a task holds it
    pub fn try_read<R>(&self, read: impl FnOnce(&ComputationState) -> R) -> std::result::Result<R, BorrowError> {
        self.shared.inner.try_borrow().map(|inner| read(&inner.state))
    }

    /// Cancel a run by its id, e.g. the run of a query of a task that the user stopped: its future is dropped, the host
    /// aborts its calls and its task ends cancelled. False for a run that doesn't run.
    pub fn cancel_run(&self, run: RunId) -> bool {
        let taken = self.shared.inner.borrow_mut().runs.remove(&run);
        let Some(taken) = taken else { return false };
        cancel_runs(&self.shared, vec![(run, taken)]);
        true
    }

    /// Analyze a result: start its computation, import it with row numbers, compute the statistics, the system
    /// columns and the summaries of its columns. The result is a table of the host that the analysis knows by its
    /// rows and its schema, the handle of the table goes to the computation; a result without columns has nothing to
    /// analyze and releases it. The call starts the computation with the result as its table, the future runs the
    /// steps. The analysis stops without an error once the computation is gone, e.g. replaced by the computation of a
    /// later result. A cancel of `stop` stops it with an error once the result is
    /// imported: the import finishes, since the rows of a result that showed are read from it, the other runs of the
    /// computation end cancelled, the steps after them don't start, the computation keeps what the analysis computed.
    /// The end of the future lets go of the analysis, which the previews of the table wait for, also when the caller
    /// drops it.
    #[allow(clippy::too_many_arguments)]
    pub fn analyze_table(
        &self,
        table_id: TableId,
        table: TableShape,
        handle: Handle,
        connection_id: Option<String>,
        client_context: Option<String>,
        options: AnalyzeTableOptions,
        stop: CancellationToken,
    ) -> impl Future<Output = Result<()>> + 'static {
        let shared = self.shared.clone();
        let started = start_analysis(&shared, table_id, table, handle, connection_id, client_context)
            .map(|started| (AnalysisEnd::new(&shared, table_id, started.input), started));
        async move {
            let Some((end, started)) = started else { return Ok(()) };
            // A stop cancels the runs of the computation, e.g. the step that runs. The import and the reads of the rows
            // go on: the result keeps its rows, a run that a stop ends showed it already.
            let watch = (shared.clone(), end.ended.clone(), stop.clone());
            shared.host.spawn(Box::pin(async move {
                let (shared, ended, stop) = watch;
                if ended.run(stop.cancelled()).await.is_some() {
                    let runs = shared
                        .inner
                        .borrow_mut()
                        .take_runs(|run| run.table_id == table_id && run.kind != RunKind::Rows);
                    cancel_runs(&shared, runs);
                    ended.cancelled().await;
                }
                // What the analysis held, also one that the caller dropped
                tell_host(&shared, false);
            }));
            analyze(&shared, started, options, &stop).await
        }
    }
}

fn now<H: ComputeHost>(shared: &Shared<H>) -> Timestamp {
    let now = shared.host.now();
    if now.is_finite() {
        now as Timestamp
    } else {
        0
    }
}

/// A small table that a run read to parse it: the rows for the finish of its plan and the Arrow IPC stream for the host
struct ReadTable {
    table: ResultTable,
    ipc: Vec<u8>,
}

impl ReadTable {
    /// The rows and the schema, what the state keeps of the table besides its handle
    fn shape(&self) -> (u64, SchemaRef) {
        (self.table.num_rows() as u64, self.table.schema().clone())
    }
}

/// Hand a table that a run read over to the host and hold it
fn adopt<H: ComputeHost>(shared: &Shared<H>, ipc: &[u8], (rows, schema): (u64, SchemaRef)) -> Result<ArrowTable> {
    let handle = shared
        .host
        .register_table(ipc)
        .map_err(|e| Error::invalid_argument(format!("handing a table over to the host failed: {e}")))?;
    Ok(shared.releases.hold_table(handle, rows, schema))
}

/// A new data frame, a task creates its table
fn new_data_frame<H: ComputeHost>(shared: &Shared<H>) -> DataFrame {
    shared.releases.hold_data_frame(shared.inner.borrow_mut().allocate())
}

fn cancel_runs<H: ComputeHost>(shared: &Shared<H>, runs: Vec<(RunId, Run)>) {
    for (id, run) in runs {
        run.cancel.cancel();
        shared.host.cancel(id);
    }
}

/// Release what nothing holds any more, and tell the host of it and of a change of the state: the data frames are
/// dropped in tasks of the host, which releases its tables with the change. A state must not be borrowed here.
fn tell_host<H: ComputeHost>(shared: &Rc<Shared<H>>, changed: bool) {
    for data_frame in shared.releases.take_data_frames() {
        let task_shared = shared.clone();
        shared.host.spawn(Box::pin(async move {
            let host = &task_shared.host;
            let name = data_frame_table_name(data_frame);
            if let Err(error) = host.drop_table(&name).await {
                let error = error.to_string();
                host.log(LogLevel::Warn, "Failed to drop a data frame", &[("table", &name), ("error", &error)]);
            }
        }));
    }
    let tables = shared.releases.take_tables();
    if changed || !tables.is_empty() {
        let effects: Vec<HandleEffect> = tables.into_iter().map(|handle| HandleEffect::Release { handle }).collect();
        shared.host.changed(&effects);
    }
}

/// Change the computation of a table and tell the host. `change` returns whether the computation changed, a result
/// that it doesn't take goes with it. False for a table without a computation.
fn change<H: ComputeHost>(
    shared: &Rc<Shared<H>>,
    table_id: TableId,
    change: impl FnOnce(&mut TableComputation) -> bool,
) -> bool {
    let changed = shared.inner.borrow_mut().state.change(table_id, change);
    tell_host(shared, changed);
    changed
}

/// What a run needs of a computation, none without it
fn computation_info<H: ComputeHost>(shared: &Shared<H>, table_id: TableId) -> Option<ComputationInfo> {
    let inner = shared.inner.borrow();
    let computation = inner.state.computation(table_id)?;
    Some(ComputationInfo {
        connection_id: computation.connection_id.clone(),
        client_context: computation.client_context.clone(),
        schema: computation.data_table.schema.clone(),
    })
}

fn cancelled_error(title: &str) -> Error {
    Error::invalid_argument(format!("{title} was cancelled"))
}

/// Why a run ended without its value
enum RunError {
    /// Its token or a call of the host was cancelled
    Cancelled,
    /// It failed
    Failed(Error),
}

type RunResult<T> = std::result::Result<T, RunError>;

impl From<Error> for RunError {
    fn from(error: Error) -> Self {
        RunError::Failed(error)
    }
}

impl RunError {
    /// The error of a run of a title
    fn into_error(self, title: &str) -> Error {
        match self {
            RunError::Cancelled => cancelled_error(title),
            RunError::Failed(error) => error,
        }
    }
}

/// The error of a call of the host in a run: cancelled if the host cancelled the call, else the error that `failed`
/// makes of it
fn host_failed(error: HostError, failed: impl FnOnce(HostError) -> Error) -> RunError {
    if error.is_cancelled() {
        RunError::Cancelled
    } else {
        RunError::Failed(failed(error))
    }
}

/// Ends a run once its future ended or was dropped
struct EndRunOnDrop<H: ComputeHost> {
    shared: Rc<Shared<H>>,
    run: RunId,
}

impl<H: ComputeHost> Drop for EndRunOnDrop<H> {
    fn drop(&mut self) {
        if let Ok(mut inner) = self.shared.inner.try_borrow_mut() {
            inner.runs.remove(&self.run);
        }
    }
}

/// The context of a new run
fn new_run<H: ComputeHost>(
    shared: &Shared<H>,
    table_id: TableId,
    info: &ComputationInfo,
    title: &'static str,
) -> ComputeContext {
    ComputeContext {
        table_id,
        title,
        connection_id: info.connection_id.clone(),
        client_context: info.client_context.clone(),
        run: shared.inner.borrow_mut().allocate(),
    }
}

/// Start a run of a computation, the returned future runs the one of the run. A run that was cancelled ends cancelled,
/// also before its first step.
fn start_run<H, T>(
    shared: &Rc<Shared<H>>,
    table_id: TableId,
    run: RunId,
    kind: RunKind,
    future: impl Future<Output = RunResult<T>> + 'static,
) -> impl Future<Output = RunResult<T>> + 'static
where
    H: ComputeHost,
    T: 'static,
{
    let cancel = CancellationToken::new();
    let future = cancel.run(future);
    shared.inner.borrow_mut().runs.insert(run, Run { table_id, kind, cancel });
    let end = EndRunOnDrop { shared: shared.clone(), run };
    async move {
        let _end = end;
        future.await.unwrap_or(Err(RunError::Cancelled))
    }
}

/// Create the table of a query and keep the rows of its read with the host
async fn run_query_kept<H: ComputeHost>(
    shared: &Shared<H>,
    query: &TaskQuery,
    context: &ComputeContext,
) -> RunResult<ArrowTable> {
    let host = &shared.host;
    let failed = |e: HostError| host_failed(e, |e| query.failed(e));
    host.create_table(&query.table_name, &query.sql, context).await.map_err(failed)?;
    let read = query.read_sql.as_deref().ok_or_else(|| RunError::Failed(query.failed("the task reads no table")))?;
    let KeptTable { handle, shape } = host.query_table(read, context).await.map_err(failed)?;
    Ok(shared.releases.hold_table(handle, shape.rows, shape.schema))
}

/// Create the table of a query without reading it
async fn run_create<H: ComputeHost>(shared: &Shared<H>, query: &TaskQuery, context: &ComputeContext) -> RunResult<()> {
    let failed = |e: HostError| host_failed(e, |e| query.failed(e));
    shared.host.create_table(&query.table_name, &query.sql, context).await.map_err(failed)
}

/// Create the table of a query and read it back to parse it, for the small tables of the statistics and the summaries
async fn run_query<H: ComputeHost>(
    shared: &Shared<H>,
    query: &TaskQuery,
    context: &ComputeContext,
) -> RunResult<ReadTable> {
    let host = &shared.host;
    let failed = |e: HostError| host_failed(e, |e| query.failed(e));
    host.create_table(&query.table_name, &query.sql, context).await.map_err(failed)?;
    let read = query.read_sql.as_deref().ok_or_else(|| RunError::Failed(query.failed("the task reads no table")))?;
    let ipc = host.query(read, context).await.map_err(failed)?;
    let table = ResultTable::from_ipc_stream(&ipc).map_err(|e| query.failed(e))?;
    Ok(ReadTable { table, ipc })
}

/// The statistics of a table aggregation, the values that the runtime read of its table
fn stats_of(aggregation: &TableAggregation) -> Result<TableStats> {
    let unknown = || Error::invalid_argument("the statistics of the table are unknown");
    let row = aggregation.table.stats.clone().ok_or_else(unknown)?;
    let count_star_field_name = aggregation.count_star_field_name.clone();
    Ok(TableStats { data_frame: aggregation.data_frame.clone(), row, count_star_field_name })
}

/// The summary of a column, its table goes to the host
fn column_aggregate<H: ComputeHost>(
    shared: &Shared<H>,
    read: &ReadTable,
    result: ColumnAggregateResult,
) -> Result<ColumnAggregate> {
    let shape = read.shape();
    Ok(match result {
        ColumnAggregateResult::Ordinal { data_frame, analysis, .. } => ColumnAggregate::Ordinal(ColumnSummary {
            table: adopt(shared, &read.ipc, shape)?,
            data_frame,
            analysis: Some(Arc::new(ColumnSummaryAnalysis::Ordinal(analysis))),
        }),
        ColumnAggregateResult::String { data_frame, analysis, .. } => ColumnAggregate::String(ColumnSummary {
            table: adopt(shared, &read.ipc, shape)?,
            data_frame,
            analysis: Some(Arc::new(ColumnSummaryAnalysis::String(analysis))),
        }),
    })
}

/// Start a task: its computation tracks it as the latest of its kind. The returned future runs it: `compute` makes the
/// result, which goes to the computation with `set` and to the caller. None if the computation is gone or doesn't have
/// the column group of the task. What the task and its result still hold goes with the next call of `tell_host`.
fn start_task<H, T, F, R>(
    shared: &Rc<Shared<H>>,
    table_id: TableId,
    task: T,
    kind: RunKind,
    compute: impl FnOnce(Rc<Shared<H>>, T, SchemaRef, ComputeContext) -> F + 'static,
    set: impl FnOnce(&mut TableComputation, R, Timestamp) -> bool + 'static,
) -> Option<impl Future<Output = Result<R>> + 'static>
where
    H: ComputeHost,
    T: ComputationTask,
    F: Future<Output = RunResult<R>> + 'static,
    R: Clone + 'static,
{
    let info = computation_info(shared, table_id)?;
    let context = new_run(shared, table_id, &info, T::TITLE);
    let run = context.run;
    let started = now(shared);
    if !change(shared, table_id, |computation| computation.start_task(run, &task, started)) {
        return None;
    }
    let computed = start_run(shared, table_id, run, kind, compute(shared.clone(), task.clone(), info.schema, context));
    let shared = shared.clone();
    Some(async move {
        let started = shared.host.now();
        let result = computed.await;
        let (title, table, now) = (T::TITLE, table_id.to_string(), now(&shared));
        let (status, error) = match result {
            Ok(value) => {
                let duration = format!("{}", (shared.host.now() - started).max(0.0).floor());
                let details = [("table", table.as_str()), ("duration", &duration)];
                shared.host.log(LogLevel::Info, &format!("{title} succeeded"), &details);
                change(&shared, table_id, |computation| set(computation, value.clone(), now));
                return Ok(value);
            }
            Err(RunError::Cancelled) => {
                shared.host.log(LogLevel::Info, &format!("{title} was cancelled"), &[("table", &table)]);
                (TaskStatus::Cancelled, cancelled_error(title))
            }
            Err(RunError::Failed(error)) => {
                let details = [("table", table.as_str()), ("error", &error.to_string())];
                shared.host.log(LogLevel::Warn, &format!("{title} failed"), &details);
                (TaskStatus::Failed, error)
            }
        };
        let message = error.to_string();
        change(&shared, table_id, |computation| computation.fail_task(run, &task, status, message, now));
        Err(error)
    })
}

/// Run a task that started in a task of the host, then derive the tasks of its computation again. False without one:
/// its computation is gone.
fn spawn_task<H, R>(
    shared: &Rc<Shared<H>>,
    table_id: TableId,
    started: Option<impl Future<Output = Result<R>> + 'static>,
) -> bool
where
    H: ComputeHost,
    R: 'static,
{
    let Some(run) = started else { return false };
    let task_shared = shared.clone();
    shared.host.spawn(Box::pin(async move {
        // A failed run reported its error as the progress of its task
        let _ = run.await;
        refresh(&task_shared, table_id);
        tell_host(&task_shared, false);
    }));
    true
}

// The tasks: each computes its result into a new data frame

/// Filter the rows, no filter without filters
fn start_filtering<H: ComputeHost>(shared: &Rc<Shared<H>>, task: TableFilteringTask) -> bool {
    let (table_id, version) = (task.table_id, task.table_version);
    let started = start_task(
        shared,
        table_id,
        task,
        RunKind::Task,
        |shared, task, _, context| async move {
            if task.filters.is_empty() {
                return Ok(None);
            }
            let plan = plan_table_filtering(&task, new_data_frame(&shared));
            let table = run_query_kept(&shared, &plan.query, &context).await?;
            Ok(Some(plan.finish(table)))
        },
        move |computation, filter, now| computation.set_filter(version, filter, now),
    );
    spawn_task(shared, table_id, started)
}

/// Order the rows
fn start_ordering<H: ComputeHost>(
    shared: &Rc<Shared<H>>,
    task: TableOrderingTask,
) -> Option<impl Future<Output = Result<OrderingTable>> + 'static> {
    let table_id = task.table_id;
    start_task(
        shared,
        table_id,
        task,
        RunKind::Task,
        |shared, task, _, context| async move {
            let plan = plan_table_ordering(&task, new_data_frame(&shared));
            let table = run_query_kept(&shared, &plan.query, &context).await?;
            Ok(plan.finish(table))
        },
        TableComputation::set_ordering,
    )
}

/// Search the data. A search that fails drops the rows of the search before it.
fn start_data_search<H: ComputeHost>(shared: &Rc<Shared<H>>, task: DataSearchTask) -> bool {
    let (table_id, request_id) = (task.table_id, task.request_id);
    let (data_frame, searched) = (task.input_data_frame.clone(), task.input_data_frame.clone());
    let started = start_task(
        shared,
        table_id,
        task,
        RunKind::DataSearch,
        |shared, task, _, context| async move {
            let plan = plan_data_search(&task, new_data_frame(&shared));
            let table = run_query_kept(&shared, &plan.query, &context).await?;
            Ok(plan.finish(table))
        },
        move |computation, search, now| computation.set_data_search(&searched, search, now),
    );
    let task_shared = shared.clone();
    let started = started.map(|run| async move {
        let searched = run.await;
        if let Err(error) = &searched {
            let error = error.to_string();
            change(&task_shared, table_id, |computation| computation.fail_data_search(&data_frame, request_id, error));
        }
        searched
    });
    spawn_task(shared, table_id, started)
}

/// Compute the statistics of the table, with the column groups that name their fields
fn start_table_aggregation<H: ComputeHost>(
    shared: &Rc<Shared<H>>,
    task: TableAggregationTask,
) -> Option<impl Future<Output = Result<(TableAggregation, Vec<ColumnGroup>)>> + 'static> {
    let table_id = task.table_id;
    start_task(
        shared,
        table_id,
        task,
        RunKind::Task,
        |shared, task, schema, context| async move {
            let plan = plan_table_aggregation(&task, new_data_frame(&shared));
            let read = run_query(&shared, &plan.query, &context).await?;
            let aggregation = plan.finish(&schema, read.table.clone())?;
            let stats = aggregation.stats;
            let mut table = adopt(&shared, &read.ipc, read.shape())?;
            table.stats = Some(stats.row);
            let table_aggregation = TableAggregation {
                table,
                data_frame: stats.data_frame,
                count_star_field_name: stats.count_star_field_name,
            };
            Ok((table_aggregation, aggregation.column_groups))
        },
        |computation, (aggregation, _), now| {
            computation.set_table_aggregation(aggregation, now);
            true
        },
    )
}

/// Compute the data frame with the system columns, and the column groups that use them. The filters and the summaries
/// read the system columns in the compute database, nothing reads their rows.
fn start_system_columns<H: ComputeHost>(
    shared: &Rc<Shared<H>>,
    task: SystemColumnsTask,
) -> Option<impl Future<Output = Result<(DataFrame, Vec<ColumnGroup>)>> + 'static> {
    let table_id = task.table_id;
    start_task(
        shared,
        table_id,
        task,
        RunKind::Task,
        |shared, task, _, context| async move {
            let plan = plan_system_columns(&task, &task.input_table.schema, new_data_frame(&shared))?;
            run_create(&shared, &plan.query, &context).await?;
            Ok((plan.query.data_frame, plan.column_groups))
        },
        |computation, (data_frame, column_groups), now| {
            computation.set_system_columns(data_frame, column_groups, now);
            true
        },
    )
}

/// Compute the summary of a column
fn start_column_aggregation<H: ComputeHost>(
    shared: &Rc<Shared<H>>,
    task: ColumnAggregationTask,
) -> Option<impl Future<Output = Result<ColumnAggregate>> + 'static> {
    let (table_id, column_id) = (task.table_id, task.column_id);
    start_task(
        shared,
        table_id,
        task,
        RunKind::Task,
        |shared, task, schema, context| async move {
            let plan = plan_column_aggregation(&task, &schema, new_data_frame(&shared))?;
            let read = run_query(&shared, &plan.query, &context).await?;
            let result = plan.finish(&stats_of(&task.table_aggregate)?, read.table.clone())?;
            Ok(column_aggregate(&shared, &read, result)?)
        },
        move |computation, aggregate, now| computation.set_column_aggregate(column_id, aggregate, now),
    )
}

/// Compute the summary of a column over the selected rows
fn start_filtered_aggregation<H: ComputeHost>(shared: &Rc<Shared<H>>, task: FilteredColumnAggregationTask) {
    let (table_id, column_id) = (task.column.table_id, task.column.column_id);
    let started = start_task(
        shared,
        table_id,
        task,
        RunKind::Task,
        |shared, task, schema, context| async move {
            let plan = plan_filtered_column_aggregation(&task, &schema, new_data_frame(&shared))?;
            let read = run_query(&shared, &plan.plan.query, &context).await?;
            let filtered = plan.finish(&stats_of(&task.column.table_aggregate)?, read.table.clone())?;
            Ok(FilteredColumnAggregate {
                aggregate: column_aggregate(&shared, &read, filtered.aggregate)?,
                filter_version: filtered.filter_version,
                data_search_request_id: filtered.data_search_request_id,
            })
        },
        move |computation, aggregate, now| computation.set_filtered_column_aggregate(column_id, aggregate, now),
    );
    spawn_task(shared, table_id, started);
}

/// Put a computation in the place of the one of a table, or none. The runs of the earlier one are cancelled. Returns
/// whether the table had a computation.
fn replace_computation<H: ComputeHost>(
    shared: &Rc<Shared<H>>,
    table_id: TableId,
    computation: Option<TableComputation>,
) -> bool {
    let starts = computation.is_some();
    let (replaced, runs) = {
        let mut inner = shared.inner.borrow_mut();
        let replaced = match computation {
            Some(computation) => inner.state.insert(computation),
            None => inner.state.remove(table_id),
        };
        let runs = if replaced { inner.take_runs(|run| run.table_id == table_id) } else { Vec::new() };
        (replaced, runs)
    };
    cancel_runs(shared, runs);
    tell_host(shared, starts || replaced);
    replaced
}

/// An analysis that started its computation, what its steps need
struct StartedAnalysis {
    table_id: TableId,
    /// The data frame of the import
    input: DataFrameId,
    start: TableAnalysisStart,
    /// The handle of the result. The computation holds it, an analysis whose computation was replaced can't import it.
    result: Handle,
}

/// Start the analysis of a result: its computation with the result as its table, none for a result without columns
fn start_analysis<H: ComputeHost>(
    shared: &Rc<Shared<H>>,
    table_id: TableId,
    table: TableShape,
    handle: Handle,
    connection_id: Option<String>,
    client_context: Option<String>,
) -> Option<StartedAnalysis> {
    let input = shared.inner.borrow_mut().allocate();
    let data_table = shared.releases.hold_table(handle, table.rows, table.schema.clone());
    let Some(start) = start_table_analysis(&table.schema) else {
        drop(data_table);
        tell_host(shared, false);
        return None;
    };
    let (fields, column_groups) = (start.fields.clone(), start.column_groups.clone());
    let computation = TableComputation::new(table_id, data_table, fields, column_groups, connection_id, client_context);
    replace_computation(shared, table_id, Some(computation));
    shared.inner.borrow_mut().analyses.insert(table_id, input);
    shared.analyzed.notify();
    Some(StartedAnalysis { table_id, input, start, result: handle })
}

/// The end of an analysis that started, once its future ended or was dropped: the watch of its stop ends, and the reads
/// that wait for the analysis look again
struct AnalysisEnd<H: ComputeHost> {
    shared: Rc<Shared<H>>,
    table_id: TableId,
    /// The data frame of the import, the analysis in `analyses`
    input: DataFrameId,
    ended: CancellationToken,
}

impl<H: ComputeHost> AnalysisEnd<H> {
    fn new(shared: &Rc<Shared<H>>, table_id: TableId, input: DataFrameId) -> Self {
        Self { shared: shared.clone(), table_id, input, ended: CancellationToken::new() }
    }
}

impl<H: ComputeHost> Drop for AnalysisEnd<H> {
    fn drop(&mut self) {
        self.ended.cancel();
        if let Ok(mut inner) = self.shared.inner.try_borrow_mut() {
            if inner.analyses.get(&self.table_id) == Some(&self.input) {
                inner.analyses.remove(&self.table_id);
            }
        }
        self.shared.analyzed.notify();
    }
}

/// The steps of an analysis that started, see `ComputeService::analyze_table`
async fn analyze<H: ComputeHost>(
    shared: &Rc<Shared<H>>,
    started: StartedAnalysis,
    options: AnalyzeTableOptions,
    stop: &CancellationToken,
) -> Result<()> {
    let StartedAnalysis { table_id, input, start, result } = started;
    // A stopped analysis starts no further step
    let check_stopped = |title: &str| if stop.is_cancelled() { Err(cancelled_error(title)) } else { Ok(()) };
    let Some(info) = computation_info(shared, table_id) else {
        return Ok(());
    };

    // Import the result with the row numbers as the first data frame, the host numbers the rows of its table and keeps
    // the numbered table, the table of the computation from now on. A stop doesn't stop the import, the rows of the
    // result are read from its data frame.
    let row_number_field = start.row_number_field_name.clone();
    let fields = start.fields.clone();
    let input = shared.releases.hold_data_frame(input);
    let context = new_run(shared, table_id, &info, IMPORT_TITLE);
    let (run, import_shared, name) = (context.run, shared.clone(), input.table_name());
    let imported = start_run(shared, table_id, run, RunKind::Rows, async move {
        let failed = |e: HostError| Error::invalid_argument(format!("importing the result failed: {e}"));
        let imported = import_shared.host.import_table(&name, result, &fields, &row_number_field, &context).await;
        imported.map_err(|e| host_failed(e, failed))
    })
    .await
    .map_err(|error| error.into_error(IMPORT_TITLE));
    let data_table = match imported {
        Ok(KeptTable { handle, shape }) => shared.releases.hold_table(handle, shape.rows, shape.schema),
        Err(error) => {
            drop(input);
            tell_host(shared, false);
            return Err(error);
        }
    };
    let row_number_field = start.row_number_field_name.clone();
    change(shared, table_id, |computation| {
        computation.set_imported_table(input.clone(), data_table.clone(), row_number_field);
        true
    });
    // The reads that wait for the rows read them now
    shared.analyzed.notify();

    // The statistics
    check_stopped("Table aggregation")?;
    let task = table_aggregation_task(table_id, start.column_groups, input.clone());
    let Some(run) = start_table_aggregation(shared, task) else { return Ok(()) };
    let (aggregation, column_groups) = run.await?;

    // The system columns
    check_stopped("System column computation")?;
    let task = system_columns_task(
        table_id,
        column_groups,
        data_table.clone(),
        input,
        start.row_number_field_name,
        aggregation.clone(),
    );
    let Some(run) = start_system_columns(shared, task) else { return Ok(()) };
    let (data_frame, column_groups) = run.await?;
    // The filters, the ordering and the searches that the app asked for before the data frame was there
    refresh(shared, table_id);

    // The summaries of the columns
    let started = shared.host.now();
    let tasks = column_aggregation_tasks(table_id, &column_groups, &data_frame, &aggregation, options);
    let count = tasks.len();
    for task in tasks {
        check_stopped("Column aggregation")?;
        let Some(run) = start_column_aggregation(shared, task) else { return Ok(()) };
        run.await?;
    }
    if count > 0 {
        let (table_name, rows, count) = (table_id.to_string(), data_table.rows().to_string(), count.to_string());
        let duration = format!("{}", (shared.host.now() - started).max(0.0).floor());
        let details =
            [("table", table_name.as_str()), ("rows", &rows), ("aggregates", &count), ("duration", &duration)];
        shared.host.log(LogLevel::Info, "Computed column aggregates", &details);
    }
    Ok(())
}

// The requests of the app. The app says what it wants of a computation: an ordering, a selection in the summary of a
// column, a search, the summary of a column over the selected rows. The service derives the tasks from the state and
// runs them; a request that the state already answers, or that a running task answers, runs nothing. After a task the
// service derives again: a new filter orders the rows again, a search that the app asked for before the data frame
// was there starts once it is.

impl<H: ComputeHost> ComputeService<H> {
    /// Delete the computation of a table, its runs are cancelled
    pub fn delete_computation(&self, table_id: TableId) -> bool {
        replace_computation(&self.shared, table_id, None)
    }

    /// Order the rows by the constraints, none clears the ordering
    pub fn order_by(&self, table_id: TableId, constraints: Vec<OrderByConstraint>) -> bool {
        if constraints.is_empty() {
            return change(&self.shared, table_id, |computation| {
                computation.clear_ordering();
                true
            });
        }
        let task = {
            let inner = self.shared.inner.borrow();
            inner.state.computation(table_id).and_then(|computation| ordering_task(computation, Some(&constraints)))
        };
        task.is_some_and(|task| spawn_task(&self.shared, table_id, start_ordering(&self.shared, task)))
    }

    /// Order the rows and wait for the ordering, e.g. of the result of a query that replaces an ordered one. An
    /// ordering of fields that the table doesn't have is skipped.
    pub fn order_by_and_wait(
        &self,
        table_id: TableId,
        constraints: Vec<OrderByConstraint>,
    ) -> impl Future<Output = Result<()>> + 'static {
        let shared = self.shared.clone();
        async move {
            let task = {
                let inner = shared.inner.borrow();
                inner.state.computation(table_id).and_then(|computation| {
                    let known = constraints.iter().all(|c| computation.data_table_fields.contains(&c.field));
                    if constraints.is_empty() || !known {
                        return None;
                    }
                    ordering_task(computation, Some(&constraints))
                })
            };
            let Some(run) = task.and_then(|task| start_ordering(&shared, task)) else { return Ok(()) };
            let ordered = run.await.map(|_| ());
            tell_host(&shared, false);
            ordered
        }
    }

    /// Select a range of bins in the histogram of a column group, none clears the selection of the column
    pub fn histogram_filter(&self, table_id: TableId, column_group: u32, brush: Option<(f64, f64)>) -> bool {
        let filters = {
            let inner = self.shared.inner.borrow();
            let Some(computation) = inner.state.computation(table_id) else {
                return false;
            };
            let Some(ColumnGroup::Ordinal(group)) = computation.column_groups.get(column_group as usize) else {
                return false;
            };
            if computation.cross_filters.contains_histogram_filter(column_group, brush) {
                return false;
            }
            let mut filters = computation.cross_filters.clone();
            filters.add_histogram_filter(column_group, group, brush);
            filters
        };
        self.set_cross_filters(table_id, filters)
    }

    /// Toggle a frequent value of a column group, see `CrossFilters::select_most_frequent_value`: the value joins the
    /// selection or leaves it, none clears the selection
    pub fn most_frequent_value_filter(&self, table_id: TableId, column_group: u32, value_id: Option<i64>) -> bool {
        let filters = {
            let inner = self.shared.inner.borrow();
            let Some(computation) = inner.state.computation(table_id) else {
                return false;
            };
            let Some(ColumnGroup::String(group)) = computation.column_groups.get(column_group as usize) else {
                return false;
            };
            if group.value_id_field_name.is_none() {
                return false;
            }
            let current = &computation.cross_filters;
            let mut filters = current.clone();
            filters.select_most_frequent_value(column_group, group, value_id);
            if filters.selects_same(current) {
                return false;
            }
            filters
        };
        self.set_cross_filters(table_id, filters)
    }

    /// Clear the selections of all columns
    pub fn clear_cross_filters(&self, table_id: TableId) -> bool {
        self.set_cross_filters(table_id, CrossFilters::new())
    }

    fn set_cross_filters(&self, table_id: TableId, filters: CrossFilters) -> bool {
        let changed = change(&self.shared, table_id, |computation| computation.set_cross_filters(filters));
        refresh(&self.shared, table_id);
        changed
    }

    /// Search the columns or the data, an empty pattern ends the search
    pub fn set_search_pattern(&self, table_id: TableId, kind: SearchKind, pattern: String) -> bool {
        let changed = change(&self.shared, table_id, |computation| computation.set_search_pattern(kind, pattern));
        if changed {
            let superseded = |run: &Run| {
                run.table_id == table_id
                    && match kind {
                        SearchKind::Columns => matches!(run.kind, RunKind::ColumnSearch(_)),
                        SearchKind::Data => run.kind == RunKind::DataSearch,
                    }
            };
            let runs = self.shared.inner.borrow_mut().take_runs(superseded);
            cancel_runs(&self.shared, runs);
        }
        refresh(&self.shared, table_id);
        changed
    }

    /// Compute the summary of a column over the selected rows if it is outdated, e.g. once the column shows
    pub fn request_filtered_column_aggregation(&self, table_id: TableId, column_id: u32) {
        let shared = &self.shared;
        let request = {
            let inner = shared.inner.borrow();
            if inner.runs(table_id, RunKind::SelectionCount(column_id)) {
                return;
            }
            match inner.state.computation(table_id) {
                Some(computation) => filtered_aggregation_request(computation, column_id),
                None => None,
            }
        };
        let Some(request) = request else { return };
        let mut task = request.task;
        let sql = match request.count {
            SelectionCount::Rows(rows) => {
                task.selection_row_count = rows;
                start_filtered_aggregation(shared, task);
                return;
            }
            SelectionCount::Query { sql } => sql,
        };
        let Some(info) = computation_info(shared, table_id) else { return };
        let title = FilteredColumnAggregationTask::TITLE;
        let context = new_run(shared, table_id, &info, title);
        let (run, task_shared) = (context.run, shared.clone());
        let counted = start_run(shared, table_id, run, RunKind::SelectionCount(column_id), async move {
            let failed = |e: HostError| Error::invalid_argument(format!("counting the selected rows failed: {e}"));
            let ipc = task_shared.host.query(&sql, &context).await.map_err(|e| host_failed(e, failed))?;
            Ok(read_count(&ipc)?)
        });
        let shared = shared.clone();
        self.shared.host.spawn(Box::pin(async move {
            let counted = counted.await.map_err(|error| error.into_error(title));
            match counted {
                Ok(rows) => {
                    task.selection_row_count = rows;
                    start_filtered_aggregation(&shared, task);
                }
                Err(error) => {
                    let details = [("error", &*error.to_string())];
                    shared.host.log(LogLevel::Warn, "Failed to summarize a column over the selected rows", &details);
                    drop(task);
                    tell_host(&shared, false);
                }
            }
        }));
    }

    /// Rows of a result, e.g. the first ones for a terminal or the last ones for a KPI card: at most `limit` rows from
    /// `offset` in the order of the result, its fields without the columns of the computation, as an Arrow IPC stream.
    /// They are read from the data frame of the computation, so the preview is as small as its limit and the result
    /// itself stays with the host. Filters, searches and orderings of the grid don't apply. With `row_numbers` the row
    /// numbers of the rows follow the fields, e.g. for a chart whose cross filters select rows by them. A preview reads
    /// like every read of rows (`read`).
    pub fn preview(
        &self,
        table_id: TableId,
        offset: u64,
        limit: u64,
        row_numbers: bool,
    ) -> impl Future<Output = Result<Vec<u8>>> + 'static {
        let shared = self.shared.clone();
        async move {
            let plan = |computation: &TableComputation| {
                let data_frame = computation.data_frame.as_ref()?;
                let row_number_field = computation.row_number_field.as_deref()?;
                Some(preview_data_frame_sql(
                    data_frame,
                    &computation.data_table_fields,
                    row_number_field,
                    offset,
                    limit,
                    row_numbers,
                ))
            };
            read(&shared, table_id, PREVIEW_TITLE, plan, |sql, context| {
                let shared = shared.clone();
                async move {
                    let failed = |e: HostError| Error::invalid_argument(format!("reading the preview failed: {e}"));
                    shared.host.query(&sql, &context).await.map_err(|e| host_failed(e, failed))
                }
            })
            .await
        }
    }

    /// Write all rows of a result into a Parquet file at a path of the compute database, e.g. a folder that the host
    /// mounted for a download: the fields of the result in its order, without the columns of the computation. Hyper
    /// copies the rows from the data frame of the computation, they don't pass through the host. Reads like every read
    /// of rows (`read`).
    pub fn export_parquet(&self, table_id: TableId, path: String) -> impl Future<Output = Result<()>> + 'static {
        let shared = self.shared.clone();
        async move {
            let plan = |computation: &TableComputation| {
                let data_frame = computation.data_frame.as_ref()?;
                let row_number_field = computation.row_number_field.as_deref()?;
                Some(copy_data_frame_to_parquet_sql(
                    data_frame,
                    &computation.data_table_fields,
                    row_number_field,
                    &path,
                ))
            };
            read(&shared, table_id, PARQUET_TITLE, plan, |sql, context| {
                let shared = shared.clone();
                async move {
                    let failed =
                        |e: HostError| Error::invalid_argument(format!("writing the Parquet file failed: {e}"));
                    shared.host.query(&sql, &context).await.map_err(|e| host_failed(e, failed))?;
                    Ok(())
                }
            })
            .await
        }
    }

    /// A window of the rows that the grid of a result shows: the rows that pass the filters and the data search in
    /// the order of the ordering, from `offset`, at most `limit`, with the fields of the result and its row numbers,
    /// as an Arrow IPC stream with the count of the rows that show. The rows are read from the data frame of the
    /// computation, a window is as small as its limit. Reads like every read of rows (`read`).
    pub fn read_rows(
        &self,
        table_id: TableId,
        offset: u64,
        limit: u64,
    ) -> impl Future<Output = Result<RowWindow>> + 'static {
        let shared = self.shared.clone();
        async move {
            let plan = |computation: &TableComputation| plan_row_window(computation, offset, limit);
            read(&shared, table_id, ROWS_TITLE, plan, |plan, context| {
                let shared = shared.clone();
                async move {
                    let failed = |e: HostError| Error::invalid_argument(format!("reading the rows failed: {e}"));
                    let rows = match plan.rows {
                        WindowRows::Known(rows) => rows,
                        WindowRows::Counted(sql) => {
                            let ipc = shared.host.query(&sql, &context).await.map_err(|e| host_failed(e, failed))?;
                            read_count(&ipc)?
                        }
                    };
                    let ipc = shared.host.query(&plan.sql, &context).await.map_err(|e| host_failed(e, failed))?;
                    Ok(RowWindow { rows, ipc })
                }
            })
            .await
        }
    }
}

/// A read of the rows of a result: the window of a grid, a preview or an export. It is planned once the result is
/// imported, the summaries and the system columns don't have to be there: a step of the analysis that fails costs the
/// summaries, not the rows. A read waits for the import of an analysis that runs and fails for a table whose import
/// failed, or once its computation is gone. A read that fails after its computation changed, e.g. the system columns
/// replaced the data frame that it read, a filter dropped the table that it joined or the result ran again, is
/// planned again on the computation as it is now: it failed since the state moved on, not since the read is wrong.
async fn read<H, P, T, F>(
    shared: &Rc<Shared<H>>,
    table_id: TableId,
    title: &'static str,
    plan: impl Fn(&TableComputation) -> Option<P>,
    run: impl Fn(P, ComputeContext) -> F,
) -> Result<T>
where
    H: ComputeHost,
    F: Future<Output = RunResult<T>> + 'static,
    T: 'static,
{
    loop {
        let (planned, planned_on) = analyzed(shared, table_id, |computation| {
            plan(computation).map(|planned| (planned, computation.revision()))
        })
        .await?;
        let info = computation_info(shared, table_id).ok_or_else(|| no_computation(table_id))?;
        let context = new_run(shared, table_id, &info, title);
        let read = start_run(shared, table_id, context.run, RunKind::Rows, run(planned, context));
        let error = match read.await {
            Ok(value) => return Ok(value),
            Err(error) => error,
        };
        let now = shared.inner.borrow().state.computation(table_id).map(TableComputation::revision);
        match now {
            Some(now) if now != planned_on => continue,
            _ => return Err(error.into_error(title)),
        }
    }
}

fn no_computation(table_id: TableId) -> Error {
    Error::invalid_argument(format!("the table {table_id} has no computation"))
}

/// What a read plans of a computation once it can: waits while an analysis runs and the plan needs more of it, e.g. the
/// import. Fails for a table whose analysis ended without what the plan needs, or once its computation is gone.
async fn analyzed<H: ComputeHost, T>(
    shared: &Rc<Shared<H>>,
    table_id: TableId,
    plan: impl Fn(&TableComputation) -> Option<T>,
) -> Result<T> {
    shared
        .analyzed
        .wait_for(|| {
            let inner = shared.inner.borrow();
            let Some(computation) = inner.state.computation(table_id) else {
                return Some(Err(no_computation(table_id)));
            };
            match plan(computation) {
                Some(planned) => Some(Ok(planned)),
                None if inner.analyses.contains_key(&table_id) => None,
                None => {
                    let message = format!("the result of the table {table_id} is not analyzed");
                    Some(Err(Error::invalid_argument(message)))
                }
            }
        })
        .await
}

/// The count that a query of a count read, the first value of its first row, 0 without rows
fn read_count(ipc: &[u8]) -> Result<u64> {
    let table = ResultTable::from_ipc_stream(ipc)?;
    let count = if table.num_rows() == 0 { None } else { table.integer_value(0, 0)? };
    Ok(count.and_then(|count| u64::try_from(count).ok()).unwrap_or(0))
}

/// How the rows of a selection are counted: known, or by a query that intersects the filter and the data search
enum SelectionCount {
    Rows(u64),
    Query { sql: String },
}

/// A summary over the selected rows to compute, the rows of the selection still to count
struct FilteredAggregationRequest {
    task: FilteredColumnAggregationTask,
    count: SelectionCount,
}

/// The summary of a column over the selected rows that is outdated and that no task computes, none if there is
/// nothing to compute
fn filtered_aggregation_request(computation: &TableComputation, column_id: u32) -> Option<FilteredAggregationRequest> {
    let column = column_id as usize;
    if !computation.filtered_column_aggregate_outdated(column) {
        return None;
    }
    let table_aggregate = computation.table_aggregation.clone()?;
    let input_data_frame = computation.data_frame.clone()?;
    let column_entry = computation.column_groups.get(column)?.clone();
    let unfiltered_aggregate = computation.column_aggregate(column)?.clone();
    let filter_table = computation.filter_table.clone();
    let data_search_table = computation.data_search_table.clone();
    let version = filter_table.as_ref().map_or(computation.version, |filter| filter.version);
    let search = data_search_table.as_ref().map(|search| search.request_id);
    // A task that runs or failed for the same selection
    let tracked = computation.tasks.filtered_column_aggregation.get(column).and_then(Option::as_ref);
    if let Some(tracked) = tracked {
        let same = tracked.task.column.table_version.filter_matches(version)
            && tracked.task.data_search_table.as_ref().map(|search| search.request_id) == search;
        if same && tracked.progress.status != TaskStatus::Succeeded {
            return None;
        }
    }
    let count = match (&filter_table, &data_search_table) {
        (Some(filter), None) => SelectionCount::Rows(filter.table.rows()),
        (None, Some(search)) => SelectionCount::Rows(search.table.rows()),
        (Some(filter), Some(search)) => {
            let row_number = quote_identifier(&filter.input_row_number_column_name);
            let sql = format!(
                "SELECT count(*) AS count FROM {} WHERE {row_number} IN (SELECT {} FROM {})",
                quote_identifier(&filter.data_frame.table_name()),
                quote_identifier(DATA_SEARCH_ROW_FIELD),
                quote_identifier(&search.data_frame.table_name()),
            );
            SelectionCount::Query { sql }
        }
        (None, None) => return None,
    };
    let task = FilteredColumnAggregationTask {
        column: ColumnAggregationTask {
            table_id: computation.table_id,
            table_version: version,
            column_id,
            column_entry,
            input_data_frame,
            table_aggregate,
        },
        filter_table,
        data_search_table,
        selection_row_count: 0,
        unfiltered_aggregate,
    };
    Some(FilteredAggregationRequest { task, count })
}

/// The filtering of the cross filters, none if the filter is current, a filtering runs, failed or was cancelled for the
/// same selection, or there is nothing to filter
fn filtering_task(computation: &TableComputation) -> Option<TableFilteringTask> {
    let input_data_frame = computation.data_frame.clone()?;
    computation.row_number_column_group?;
    let row_number_column_name = computation.row_number_field.clone()?;
    let filters = computation.cross_filters.filter_transforms();
    if let Some(tracked) = &computation.tasks.filtering {
        if tracked.progress.status == TaskStatus::Running {
            return None;
        }
        if tracked.task.filters == filters {
            let current = computation
                .filter_table
                .as_ref()
                .is_none_or(|filter| filter.version.filter_matches(computation.version));
            if matches!(tracked.progress.status, TaskStatus::Failed | TaskStatus::Cancelled) || current {
                return None;
            }
        }
    }
    if filters.is_empty() && computation.filter_table.is_none() {
        return None;
    }
    Some(TableFilteringTask {
        table_id: computation.table_id,
        // A filter of its own version, a result for an older one is stale
        table_version: computation.version.with_filter_increment(),
        input_data_table: computation.data_table.clone(),
        input_data_frame,
        row_number_column_name,
        filters,
    })
}

/// The ordering of the rows: by the constraints, or by the ones that the computation orders by. None if the ordering
/// is current, an ordering runs, failed or was cancelled for the same rows, a filter or a data search still runs, or
/// there is no ordering.
fn ordering_task(
    computation: &TableComputation,
    constraints: Option<&[OrderByConstraint]>,
) -> Option<TableOrderingTask> {
    let tracked = computation.tasks.ordering.as_ref();
    let constraints = match constraints {
        Some(constraints) => constraints,
        None => tracked
            .map(|tracked| tracked.task.ordering_constraints.as_slice())
            .filter(|constraints| !constraints.is_empty())
            .unwrap_or(&computation.data_table_ordering),
    };
    if constraints.is_empty() {
        return None;
    }
    let input_data_frame = computation.data_frame.clone()?;
    computation.row_number_column_group?;
    let row_number_column_name = computation.row_number_field.clone()?;
    let filtering =
        computation.tasks.filtering.as_ref().is_some_and(|tracked| tracked.progress.status == TaskStatus::Running);
    if filtering || computation.data_search.pending {
        return None;
    }
    let filter = computation.filter_table.as_ref().map(|filter| filter.version);
    let search = computation.data_search_table.as_ref().map(|search| search.request_id);
    if let Some(tracked) = tracked {
        let task = &tracked.task;
        let same = task.table_version.filter_matches(computation.version)
            && task.filter_table.as_ref().map(|filter| filter.version) == filter
            && task.data_search_table.as_ref().map(|search| search.request_id) == search
            && same_ordering(&task.ordering_constraints, constraints);
        let done = match tracked.progress.status {
            TaskStatus::Running | TaskStatus::Failed | TaskStatus::Cancelled => true,
            TaskStatus::Succeeded => computation.ordering_table.is_some(),
        };
        if same && done {
            return None;
        }
    }
    Some(TableOrderingTask {
        table_id: computation.table_id,
        table_version: computation.version,
        input_data_table: computation.data_table.clone(),
        input_data_frame,
        filter_table: computation.filter_table.clone(),
        data_search_table: computation.data_search_table.clone(),
        row_number_column_name,
        ordering_constraints: constraints.to_vec(),
    })
}

/// The search of the data that the app asked for, none if it is applied, runs already or has no data frame
fn data_search_task(computation: &TableComputation) -> Option<DataSearchTask> {
    let search = &computation.data_search;
    if search.requested_pattern.is_empty() || search.request_id == search.applied_request_id {
        return None;
    }
    let input_data_frame = computation.data_frame.clone()?;
    computation.row_number_column_group?;
    let row_number_column_name = computation.row_number_field.clone()?;
    if computation.tasks.data_search.as_ref().is_some_and(|tracked| tracked.task.request_id == search.request_id) {
        return None;
    }
    Some(DataSearchTask {
        table_id: computation.table_id,
        table_version: computation.version,
        input_data_frame,
        row_number_column_name,
        columns: collect_searchable_result_columns(&computation.column_groups),
        pattern: search.requested_pattern.clone(),
        request_id: search.request_id,
    })
}

/// A search of the columns that the app asked for
enum ColumnSearch {
    /// No column matches, there are no columns
    Empty { data_frame: DataFrame, request_id: u64 },
    /// Run the query of the search
    Query { data_frame: DataFrame, request_id: u64, sql: String },
}

fn column_search(inner: &Inner, computation: &TableComputation) -> Option<ColumnSearch> {
    let search = &computation.column_search;
    if search.requested_pattern.is_empty() || search.request_id == search.applied_request_id {
        return None;
    }
    let data_frame = computation.data_frame.clone()?;
    let request_id = search.request_id;
    if inner.runs(computation.table_id, RunKind::ColumnSearch(request_id)) {
        return None;
    }
    let columns = collect_searchable_result_columns(&computation.column_groups);
    Some(match build_column_search_sql(&columns, &search.requested_pattern) {
        Some(sql) => ColumnSearch::Query { data_frame, request_id, sql },
        None => ColumnSearch::Empty { data_frame, request_id },
    })
}

/// Derive the tasks of a computation from its state and start them: the filtering, the searches and the ordering
fn refresh<H: ComputeHost>(shared: &Rc<Shared<H>>, table_id: TableId) {
    let (filtering, data_search, column_search) = {
        let inner = shared.inner.borrow();
        let Some(computation) = inner.state.computation(table_id) else {
            return;
        };
        (filtering_task(computation), data_search_task(computation), column_search(&inner, computation))
    };
    if let Some(task) = filtering {
        start_filtering(shared, task);
    }
    if let Some(task) = data_search {
        start_data_search(shared, task);
    }
    match column_search {
        Some(ColumnSearch::Empty { data_frame, request_id }) => {
            change(shared, table_id, |computation| computation.set_column_matches(&data_frame, request_id, Vec::new()));
        }
        Some(ColumnSearch::Query { data_frame, request_id, sql }) => {
            start_column_search(shared, table_id, data_frame, request_id, sql)
        }
        None => {}
    }
    // The ordering waits for the filtering and the data search that just started
    let ordering = {
        let inner = shared.inner.borrow();
        inner.state.computation(table_id).and_then(|computation| ordering_task(computation, None))
    };
    if let Some(task) = ordering {
        spawn_task(shared, table_id, start_ordering(shared, task));
    }
}

/// Search the names of the columns in a task of the host
fn start_column_search<H: ComputeHost>(
    shared: &Rc<Shared<H>>,
    table_id: TableId,
    data_frame: DataFrame,
    request_id: u64,
    sql: String,
) {
    let Some(info) = computation_info(shared, table_id) else {
        return;
    };
    let title = "Column search";
    let context = new_run(shared, table_id, &info, title);
    let (run, task_shared) = (context.run, shared.clone());
    let searched = start_run(shared, table_id, run, RunKind::ColumnSearch(request_id), async move {
        let failed = |e: HostError| Error::invalid_argument(format!("the column search failed: {e}"));
        let ipc = task_shared.host.query(&sql, &context).await.map_err(|e| host_failed(e, failed))?;
        Ok(parse_column_search_matches(&ResultTable::from_ipc_stream(&ipc)?)?)
    });
    let task_shared = shared.clone();
    shared.host.spawn(Box::pin(async move {
        let shared = task_shared;
        let searched = searched.await.map_err(|error| error.into_error(title));
        // A superseded search changes nothing
        match searched {
            Ok(column_groups) => change(&shared, table_id, |computation| {
                computation.set_column_matches(&data_frame, request_id, column_groups)
            }),
            Err(error) => {
                let error = error.to_string();
                let table = table_id.to_string();
                shared.host.log(LogLevel::Warn, "Column search failed", &[("table", &table), ("error", &error)]);
                change(&shared, table_id, |computation| computation.fail_column_search(&data_frame, request_id, error))
            }
        };
        drop(data_frame);
        tell_host(&shared, false);
    }));
}
