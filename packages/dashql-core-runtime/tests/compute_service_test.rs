// The tasks of the computations on a fake compute host: an executor of a single thread and a compute database in
// memory. The database doesn't run SQL, a test answers the SELECT of a task with a table by the title of the task.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::rc::Rc;
use std::sync::Arc;

use arrow_array::types::Int32Type;
use arrow_array::{ArrayRef, Float64Array, Int64Array, ListArray, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use dashql_core::error::Result;
use dashql_core_runtime::compute::host::{ComputeContext, ComputeHost, KeptTable, RunId, TableShape};
use dashql_core_runtime::compute::service::{ComputeService, TaskOutput};
use dashql_core_runtime::compute::tasks::analyze_table::AnalyzeTableOptions;
use dashql_core_runtime::compute::tasks::result_table::ResultTable;
use dashql_core_runtime::compute::types::OrderByConstraint;
use dashql_core_runtime::compute::types::{
    ColumnAggregate, ColumnGroup, ColumnSummaryAnalysis, ComputationTask, DataFrameId, DataSearchColumn,
    DataSearchTask, FilterOp, RowFilter, ScalarFilter, TableFilteringTask, TaskStatus,
};
use dashql_core_runtime::compute::{ComputationAction, ComputationOutcome, SearchKind, TableComputation};
use dashql_core_runtime::handles::HandleEffect;
use dashql_core_runtime::host::signal::{oneshot, Receiver, Sender};
use dashql_core_runtime::host::{Host, HostError, LocalTask, LogLevel};
use dashql_core_runtime::http::CancellationToken;
use dashql_core_runtime::settings::RuntimeSettings;

use crate::compute_tasks_test::ipc_stream;

use dashql_snapshots::executor::Executor;

// The compute database

/// Answers the SELECT of a task with a table, by the title of the task and the SQL
type Answer = Box<dyn Fn(&str, &str) -> std::result::Result<ResultTable, String>>;

#[derive(Default)]
struct Database {
    /// The tables by name
    tables: BTreeMap<String, ResultTable>,
    /// The calls, in order
    calls: Vec<String>,
    /// The queries, in order
    queries: Vec<String>,
    /// The runs that the service cancelled
    cancelled: Vec<RunId>,
    /// The runs that created tables, in order
    runs: Vec<RunId>,
    /// The effects of the changes that the tasks reported
    changes: Vec<Vec<HandleEffect>>,
    /// Holds the next creation or import of a table of a title until the test releases it
    gates: BTreeMap<&'static str, Receiver<()>>,
    /// Holds the next query of a title until the test releases it, e.g. a read of rows
    query_gates: BTreeMap<&'static str, Receiver<()>>,
    /// Fails the next query of a title with an error, e.g. a table that went away while it ran
    query_failures: BTreeMap<&'static str, String>,
    /// The titles whose creations of tables the host cancels, e.g. a compute database that went away
    cancels: BTreeSet<&'static str>,
    /// The handles that the host keeps: the tables that the tasks handed over and the ones of the analyses
    handles: BTreeSet<u32>,
    /// The tables of the handles that the host keeps as tables: the results and the tables that the tasks read
    objects: BTreeMap<u32, ResultTable>,
    /// The tables that the tasks read and parsed in the module, by the SQL of the read
    parsed: Vec<String>,
    /// The next handle
    next_handle: u32,
    /// The tables of data frames that the service dropped
    dropped: BTreeSet<String>,
}

impl Database {
    /// A new handle
    fn handle(&mut self) -> u32 {
        self.next_handle += 1;
        let handle = 1000 + self.next_handle;
        self.handles.insert(handle);
        handle
    }

    /// Keep a table under a new handle
    fn keep(&mut self, table: ResultTable) -> u32 {
        let handle = self.handle();
        self.objects.insert(handle, table);
        handle
    }

    /// Release the handles of effects, like the host. The runtime releases a handle once.
    fn release(&mut self, effects: &[HandleEffect]) {
        for effect in effects {
            if let HandleEffect::Release { handle } = effect {
                assert!(self.handles.remove(handle), "the handle {handle} is released twice");
                self.objects.remove(handle);
            }
        }
    }

    /// The tables of data frames that a query reads are there
    fn check_tables(&self, sql: &str) -> std::result::Result<(), HostError> {
        let names = sql.split('"').filter(|name| name.starts_with("__df_"));
        match names.into_iter().find(|name| !self.tables.contains_key(*name)) {
            Some(name) => Err(HostError::new(format!("no table {name}"))),
            None => Ok(()),
        }
    }
}

struct FakeHost {
    executor: Rc<Executor>,
    clock: Cell<f64>,
    database: Rc<RefCell<Database>>,
    answer: Answer,
}

impl Host for FakeHost {
    fn now(&self) -> f64 {
        let now = self.clock.get() + 1.0;
        self.clock.set(now);
        now
    }

    fn sleep(&self, _ms: f64) -> impl Future<Output = ()> + 'static {
        std::future::ready(())
    }

    fn spawn(&self, task: LocalTask) {
        self.executor.spawn(task);
    }

    fn log(&self, _level: LogLevel, _message: &str, _details: &[(&str, &str)]) {}

    fn settings(&self) -> RuntimeSettings {
        RuntimeSettings::default()
    }
}

/// The table that a read names
fn read_table(sql: &str) -> Option<String> {
    let start = sql.find("\"__df_")? + 1;
    let end = start + sql.get(start..)?.find('"')?;
    sql.get(start..end).map(str::to_string)
}

/// A call of the database without the data frame that it names, the ids depend on how many the runtime allocated
fn without_data_frame(call: &str) -> String {
    call.split(' ').filter(|part| !part.starts_with("__df_")).collect::<Vec<_>>().join(" ")
}

/// The data frame that a call of the database names
fn data_frame_of(call: &str) -> Option<u64> {
    call.split(' ').find_map(|part| part.strip_prefix("__df_")).and_then(|id| id.parse().ok())
}

impl ComputeHost for FakeHost {
    async fn import_table(
        &self,
        table_name: &str,
        table: u32,
        fields: &[String],
        row_number_field: &str,
        context: &ComputeContext,
    ) -> std::result::Result<KeptTable, HostError> {
        let gate = self.database.borrow_mut().gates.remove(context.title);
        if let Some(gate) = gate {
            gate.await;
        }
        let mut database = self.database.borrow_mut();
        let table = database.objects.get(&table).ok_or_else(|| HostError::new(format!("no table {table}")))?;
        // The host names the fields, numbers the rows of its table and keeps the numbered table
        let table = imported(table, fields, row_number_field);
        database.calls.push(format!("import {table_name}"));
        database.tables.insert(table_name.to_string(), table.clone());
        let shape = shape(&table);
        Ok(KeptTable { handle: database.keep(table), shape })
    }

    async fn create_table(
        &self,
        table_name: &str,
        sql: &str,
        context: &ComputeContext,
    ) -> std::result::Result<(), HostError> {
        self.database.borrow_mut().calls.push(format!("create {table_name} ({})", context.title));
        self.database.borrow_mut().runs.push(context.run);
        self.database.borrow().check_tables(sql)?;
        let gate = self.database.borrow_mut().gates.remove(context.title);
        if let Some(gate) = gate {
            gate.await;
        }
        if self.database.borrow().cancels.contains(context.title) {
            return Err(HostError::cancelled());
        }
        // The tables that a query reads stay as long as it runs
        self.database.borrow().check_tables(sql)?;
        let table = (self.answer)(context.title, sql).map_err(HostError::new)?;
        self.database.borrow_mut().tables.insert(table_name.to_string(), table);
        Ok(())
    }

    async fn query(&self, sql: &str, context: &ComputeContext) -> std::result::Result<Vec<u8>, HostError> {
        let gate = self.database.borrow_mut().query_gates.remove(context.title);
        if let Some(gate) = gate {
            gate.await;
        }
        let failure = self.database.borrow_mut().query_failures.remove(context.title);
        if let Some(failure) = failure {
            return Err(HostError::new(failure));
        }
        self.database.borrow_mut().queries.push(sql.to_string());
        // The search of the column names reads no table, it matches the column group of the name
        if sql.contains("AS columns(column_idx") {
            let matches = table(vec![
                ("column_idx", a(Int64Array::from(vec![1]))),
                ("column_group_idx", a(Int64Array::from(vec![2]))),
            ]);
            return Ok(ipc_stream(&matches));
        }
        if sql.starts_with("SELECT count(*)") {
            let count = table(vec![("count", a(Int64Array::from(vec![1])))]);
            return Ok(ipc_stream(&count));
        }
        let name = read_table(sql).ok_or_else(|| HostError::new(format!("no table in {sql}")))?;
        let mut database = self.database.borrow_mut();
        database.parsed.push(sql.to_string());
        let table = database.tables.get(&name).ok_or_else(|| HostError::new(format!("no table {name}")))?;
        Ok(ipc_stream(table))
    }

    async fn query_table(&self, sql: &str, _context: &ComputeContext) -> std::result::Result<KeptTable, HostError> {
        self.database.borrow_mut().queries.push(sql.to_string());
        let name = read_table(sql).ok_or_else(|| HostError::new(format!("no table in {sql}")))?;
        let mut database = self.database.borrow_mut();
        let table = database.tables.get(&name).cloned().ok_or_else(|| HostError::new(format!("no table {name}")))?;
        let shape = shape(&table);
        Ok(KeptTable { handle: database.keep(table), shape })
    }

    async fn drop_table(&self, table_name: &str) -> std::result::Result<(), HostError> {
        let mut database = self.database.borrow_mut();
        database.calls.push(format!("drop {table_name}"));
        assert!(database.dropped.insert(table_name.to_string()), "the table {table_name} is dropped twice");
        database.tables.remove(table_name);
        Ok(())
    }

    fn register_table(&self, ipc: &[u8]) -> std::result::Result<u32, HostError> {
        ResultTable::from_ipc_stream(ipc).map_err(|e| HostError::new(e.to_string()))?;
        Ok(self.database.borrow_mut().handle())
    }

    fn release(&self, handle: u32) {
        let mut database = self.database.borrow_mut();
        database.handles.remove(&handle);
        database.objects.remove(&handle);
    }

    fn cancel(&self, run: RunId) {
        self.database.borrow_mut().cancelled.push(run);
    }

    fn changed(&self, effects: &[HandleEffect]) {
        let mut database = self.database.borrow_mut();
        database.release(effects);
        database.changes.push(effects.to_vec());
    }
}

// Tables

fn a<T: arrow_array::Array + 'static>(array: T) -> ArrayRef {
    Arc::new(array)
}

/// A table as the host imports it: its fields named `names`, in order, and the rows numbered from 1 in an appended
/// column
fn imported(table: &ResultTable, names: &[String], row_number_field: &str) -> ResultTable {
    assert_eq!(names.len(), table.schema().fields().len(), "a name for every field");
    let mut fields: Vec<Field> =
        table.schema().fields().iter().zip(names).map(|(field, name)| field.as_ref().clone().with_name(name)).collect();
    fields.push(Field::new(row_number_field, DataType::Int64, false));
    let schema = Arc::new(Schema::new_with_metadata(fields, table.schema().metadata().clone()));
    let mut next: i64 = 1;
    let mut batches = Vec::new();
    for batch in table.batches() {
        let rows = batch.num_rows() as i64;
        let mut columns = batch.columns().to_vec();
        columns.push(a(Int64Array::from_iter_values(next..next + rows)));
        next += rows;
        batches.push(RecordBatch::try_new(schema.clone(), columns).expect("a batch"));
    }
    ResultTable::try_new(schema, batches).expect("a table")
}

/// What the runtime knows of a table of the host
fn shape(table: &ResultTable) -> TableShape {
    TableShape { rows: table.num_rows() as u64, schema: table.schema().clone() }
}

fn table(columns: Vec<(&str, ArrayRef)>) -> ResultTable {
    let batch = RecordBatch::try_from_iter(columns).unwrap();
    ResultTable::try_new(batch.schema(), vec![batch]).unwrap()
}

/// The result of the tests: a score and a name
fn result() -> ResultTable {
    table(vec![
        ("score", a(Float64Array::from(vec![Some(42.0), Some(10.0), None, Some(30.0)]))),
        ("name", a(StringArray::from(vec![Some("a"), Some("b"), Some("a"), None]))),
    ])
}

/// What the compute database answers the tasks of the analysis of the result with
fn analysis_answer(title: &str, sql: &str) -> std::result::Result<ResultTable, String> {
    match title {
        "Table aggregation" => Ok(table(vec![
            ("_count", a(Int64Array::from(vec![4]))),
            ("_0_count", a(Int64Array::from(vec![3]))),
            ("_0_min", a(Float64Array::from(vec![10.0]))),
            ("_0_max", a(Float64Array::from(vec![42.0]))),
            ("_1_count", a(Int64Array::from(vec![3]))),
            ("_1_countd", a(Int64Array::from(vec![2]))),
        ])),
        "System column computation" => Ok(imported(&result(), &["score".into(), "name".into()], "_rownum")),
        "Column aggregation" if sql.contains("binLowerBound") => Ok(table(vec![
            ("bin", a(Int64Array::from(vec![Some(0), Some(15), None]))),
            ("count", a(Int64Array::from(vec![2, 1, 1]))),
            ("binLowerBound", a(Float64Array::from(vec![Some(10.0), Some(40.0), None]))),
        ])),
        "Column aggregation" => Ok(table(vec![
            ("key", a(StringArray::from(vec![Some("a"), Some("b"), None]))),
            ("keyId", a(Int64Array::from(vec![1, 2, 3]))),
            ("count", a(Int64Array::from(vec![2, 1, 1]))),
        ])),
        "Table filtering" => Ok(table(vec![("_rownum", a(Int64Array::from(vec![1, 4])))])),
        "Table ordering" => Ok(table(vec![("_rownum", a(Int64Array::from(vec![2, 4, 1, 3])))])),
        "Filtered column aggregation" if sql.contains("binLowerBound") => Ok(table(vec![
            ("bin", a(Int64Array::from(vec![Some(0), Some(15), None]))),
            ("count", a(Int64Array::from(vec![1, 1, 0]))),
            ("binLowerBound", a(Float64Array::from(vec![Some(10.0), Some(40.0), None]))),
        ])),
        "Data search" => Ok(table(vec![
            ("row_idx", a(Int64Array::from(vec![1]))),
            ("column_indices", a(ListArray::from_iter_primitive::<Int32Type, _, _>(vec![Some(vec![Some(0)])]))),
        ])),
        other => Err(format!("no answer for {other}")),
    }
}

struct Setup {
    executor: Rc<Executor>,
    database: Rc<RefCell<Database>>,
    service: ComputeService<FakeHost>,
}

fn setup(answer: impl Fn(&str, &str) -> std::result::Result<ResultTable, String> + 'static) -> Setup {
    let executor = Rc::new(Executor::default());
    let database = Rc::new(RefCell::new(Database::default()));
    let host = FakeHost {
        executor: executor.clone(),
        clock: Cell::new(1000.0),
        database: database.clone(),
        answer: Box::new(answer),
    };
    Setup { executor, database, service: ComputeService::new(host) }
}

impl Setup {
    /// Hold the next creation or import of a table of a title until the returned sender releases it
    fn hold(&self, title: &'static str) -> Sender<()> {
        let (release, gate): (Sender<()>, Receiver<()>) = oneshot();
        self.database.borrow_mut().gates.insert(title, gate);
        release
    }

    /// Hold the next query of a title until the returned sender releases it
    fn hold_query(&self, title: &'static str) -> Sender<()> {
        let (release, gate): (Sender<()>, Receiver<()>) = oneshot();
        self.database.borrow_mut().query_gates.insert(title, gate);
        release
    }

    /// Release what a test held and run what waited for it
    fn release(&self, held: Sender<()>) {
        held.send(());
        self.executor.run_until_stalled();
    }

    /// Take the outcome of a request of the app like the bindings and run its tasks, returns whether it changed
    fn request(&self, outcome: Result<ComputationOutcome>) -> bool {
        let outcome = outcome.unwrap();
        self.database.borrow_mut().release(&outcome.effects);
        self.executor.run_until_stalled();
        outcome.changed
    }

    /// Select bins of the histogram of the score
    fn select_bins(&self, first: f64, last: f64) {
        assert!(self.request(self.service.histogram_filter(1, 1, Some((first, last)))));
    }

    /// Search the data
    fn search(&self, pattern: &str) {
        assert!(self.request(self.service.set_search_pattern(1, SearchKind::Data, pattern.into())));
    }

    /// Read the computation of the tests
    fn computation<R>(&self, read: impl FnOnce(&TableComputation) -> R) -> R {
        self.service.read(|state| read(state.computation(1).expect("a computation")))
    }

    /// Does the host keep the table of a data frame?
    fn has_data_frame(&self, data_frame: DataFrameId) -> bool {
        self.database.borrow().tables.contains_key(&format!("__df_{data_frame}"))
    }

    /// Delete the computation: the host keeps no table and no handle of it
    fn delete(&self) {
        assert!(self.request(self.service.delete_computation(1)));
        assert_eq!(self.data_frame_tables(), BTreeSet::new());
        assert_eq!(self.database.borrow().handles, BTreeSet::new());
    }

    /// Run a future on the executor until it stalls, returns its output if it finished
    fn run<T: 'static>(&self, future: impl Future<Output = T> + 'static) -> Rc<RefCell<Option<T>>> {
        let output = Rc::new(RefCell::new(None));
        let slot = output.clone();
        self.executor.spawn(Box::pin(async move {
            *slot.borrow_mut() = Some(future.await);
        }));
        self.executor.run_until_stalled();
        output
    }

    /// The handle of the result of the tests
    fn result_handle(&self) -> u32 {
        self.database.borrow_mut().keep(result())
    }

    /// Apply an action of the host and release the handles of its effects
    fn apply(&self, action: ComputationAction) -> ComputationOutcome {
        let outcome = self.service.apply(action).unwrap();
        self.database.borrow_mut().release(&outcome.effects);
        outcome
    }

    fn analyze(&self) -> Result<()> {
        let handle = self.result_handle();
        let analysis = self.service.analyze_table(
            1,
            shape(&result()),
            handle,
            Some("connection".into()),
            None,
            AnalyzeTableOptions::default(),
            CancellationToken::new(),
        );
        let output = self.run(analysis);
        let output = output.borrow_mut().take();
        output.expect("the analysis finished")
    }

    /// The tables of the database that hold data frames
    fn data_frame_tables(&self) -> BTreeSet<String> {
        self.database.borrow().tables.keys().cloned().collect()
    }

    /// The tables of the data frames of the state
    fn state_data_frame_tables(&self) -> BTreeSet<String> {
        self.service.read(|state| state.data_frames().into_iter().map(|id| format!("__df_{id}")).collect())
    }

    fn schedule(&self, task: ComputationTask) -> u64 {
        let outcome = self.service.apply(ComputationAction::ScheduleTask { task, now: 0 }).unwrap();
        outcome.task_id.expect("a scheduled task")
    }
}

#[test]
fn analyzes_a_result() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let calls = setup.database.borrow().calls.clone();
    // The analysis imports the result, then computes the statistics, the system columns and a summary per column
    let steps: Vec<String> = calls.iter().map(|call| without_data_frame(call)).collect();
    assert_eq!(
        steps,
        [
            "import",
            "create (Table aggregation)",
            "create (System column computation)",
            "create (Column aggregation)",
            "create (Column aggregation)"
        ]
    );
    // The data frames that the analysis created are those of the state
    let created: Vec<u64> =
        calls.iter().filter(|call| call.starts_with("create ")).filter_map(|c| data_frame_of(c)).collect();
    let (statistics, system_columns, mut summaries) = setup.service.read(|state| {
        let computation = state.computation(1).expect("a computation");
        let summaries: Vec<u64> = computation
            .column_aggregates
            .iter()
            .flatten()
            .filter_map(|aggregate| match aggregate {
                ColumnAggregate::Ordinal(summary)
                | ColumnAggregate::String(summary)
                | ColumnAggregate::List(summary) => Some(summary.data_frame),
                _ => None,
            })
            .collect();
        let statistics = computation.table_aggregation.as_ref().expect("the statistics").data_frame;
        (statistics, computation.data_frame.expect("the system columns"), summaries)
    });
    assert_eq!(created[..2], [statistics, system_columns]);
    let mut created_summaries = created[2..].to_vec();
    created_summaries.sort();
    summaries.sort();
    assert_eq!(created_summaries, summaries);
    // The module parses the statistics and the summaries only: the result and the system columns stay with the host
    let mut parsed: Vec<Option<String>> = setup.database.borrow().parsed.iter().map(|sql| read_table(sql)).collect();
    let mut small: Vec<Option<String>> =
        [statistics].iter().chain(summaries.iter()).map(|id| Some(format!("__df_{id}"))).collect();
    parsed.sort();
    small.sort();
    assert_eq!(parsed, small);
    setup.service.read(|state| {
        let computation = state.computation(1).expect("a computation");
        assert_eq!(computation.connection_id.as_deref(), Some("connection"));
        assert_eq!(computation.row_number_field.as_deref(), Some("_rownum"));
        assert!(computation.row_number_column_group.is_some());
        assert_eq!(computation.data_table.rows(), 4);
        let aggregation = computation.table_aggregation.as_ref().expect("the statistics");
        assert_eq!(aggregation.table.rows(), 1);
        // The row numbers come first, then the score and the name
        assert!(matches!(computation.column_groups.first(), Some(ColumnGroup::RowNumber(_))));
        let Some(Some(ColumnAggregate::Ordinal(score))) = computation.column_aggregates.get(1) else {
            panic!("the histogram of the score")
        };
        let Some(ColumnSummaryAnalysis::Ordinal(analysis)) = score.analysis.as_deref() else { panic!("an analysis") };
        assert_eq!((analysis.total_count, analysis.count_null, analysis.count_not_null), (4, 1, 3));
        assert_eq!(analysis.bin_value_counts.first(), Some(&2));
        let Some(Some(ColumnAggregate::String(name))) = computation.column_aggregates.get(2) else {
            panic!("the frequent values of the name")
        };
        let Some(ColumnSummaryAnalysis::String(analysis)) = name.analysis.as_deref() else { panic!("an analysis") };
        assert_eq!(analysis.frequent_value_strings, vec![Some("a".to_string()), Some("b".to_string()), None]);
        assert_eq!((analysis.count_distinct, analysis.is_unique), (2, false));
        assert!(computation
            .tasks
            .column_aggregation
            .iter()
            .flatten()
            .all(|t| t.progress.status == TaskStatus::Succeeded));
        assert_eq!(computation.tasks.system_columns.as_ref().map(|t| t.progress.status), Some(TaskStatus::Succeeded));
        assert_eq!(state.scheduler_tasks().count(), 0);
    });
    // The database holds the data frames of the state
    setup.executor.run_until_stalled();
    assert_eq!(setup.data_frame_tables(), setup.state_data_frame_tables());
    assert!(!setup.database.borrow().changes.is_empty());
}

#[test]
fn a_result_without_columns_has_nothing_to_analyze() {
    let setup = setup(analysis_answer);
    let empty = ResultTable::try_new(Arc::new(Schema::empty()), Vec::new()).unwrap();
    let handle = setup.result_handle();
    let stop = CancellationToken::new();
    let analysis = setup.service.analyze_table(1, shape(&empty), handle, None, None, Default::default(), stop);
    let output = setup.run(analysis);
    assert!(matches!(output.borrow().as_ref(), Some(Ok(()))));
    assert!(setup.service.read(|state| state.computation(1).is_none()));
    assert!(setup.database.borrow().calls.is_empty());
    // The analysis didn't take the handle
    assert!(setup.database.borrow().handles.is_empty());
}

#[test]
fn the_tables_of_an_analysis_stay_with_the_host_and_go_with_the_computation() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    // The host keeps the tables that the state holds (the statistics, the system columns, two summaries), nothing else
    setup.executor.run_until_stalled();
    let held = setup.service.read(|state| state.arrow_tables());
    assert!(held.len() >= 4);
    assert_eq!(setup.database.borrow().handles, held);
    let outcome = setup.apply(ComputationAction::DeleteComputation { table_id: 1 });
    assert!(outcome.dropped);
    setup.executor.run_until_stalled();
    assert!(setup.database.borrow().handles.is_empty());
}

#[test]
fn a_failed_task_drops_its_data_frame() {
    let setup = setup(|title, sql| match title {
        "Column aggregation" => Err("the engine failed".into()),
        _ => analysis_answer(title, sql),
    });
    let error = setup.analyze().unwrap_err();
    assert!(error.to_string().contains("Computing column aggregate failed: the engine failed"), "{error}");
    setup.executor.run_until_stalled();
    // A data frame of a summary is dropped
    let calls = setup.database.borrow().calls.clone();
    let summaries: Vec<u64> =
        calls.iter().filter(|call| call.ends_with("(Column aggregation)")).filter_map(|c| data_frame_of(c)).collect();
    let dropped: Vec<u64> =
        calls.iter().filter(|call| call.starts_with("drop ")).filter_map(|c| data_frame_of(c)).collect();
    assert!(dropped.iter().any(|id| summaries.contains(id)), "{calls:?}");
    setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        let failed = computation.tasks.column_aggregation.get(1).and_then(Option::as_ref).expect("the task");
        assert_eq!(failed.progress.status, TaskStatus::Failed);
        assert!(failed.progress.failed_with_error.as_deref().unwrap_or_default().contains("the engine failed"));
        assert_eq!(state.scheduler_tasks().count(), 0);
    });
    assert_eq!(setup.data_frame_tables(), setup.state_data_frame_tables());
}

#[test]
fn filters_the_rows_of_an_analyzed_result() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let (table_version, data_table, data_frame) = setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        (computation.version, computation.data_table.clone(), computation.data_frame.unwrap())
    });
    let filtering = |value: f64| {
        ComputationTask::TableFiltering(TableFilteringTask {
            table_id: 1,
            table_version,
            input_data_table: data_table.clone(),
            input_data_frame: data_frame,
            row_number_column_name: "_rownum".into(),
            filters: vec![RowFilter::Scalar(ScalarFilter {
                field_name: "_1_bin".into(),
                op: FilterOp::GreaterEqual,
                value,
            })],
        })
    };
    let task = setup.schedule(filtering(1.0));
    let output = setup.run(setup.service.run_task(task));
    let Some(Ok(TaskOutput::Filtering(Some(filter)))) = output.borrow_mut().take() else { panic!("a filter") };
    assert_eq!(filter.table.rows(), 2);
    setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        assert_eq!(computation.filter_table.as_ref().map(|f| f.table.id), Some(filter.table.id));
        assert_eq!(computation.tasks.filtering.as_ref().map(|t| t.progress.status), Some(TaskStatus::Succeeded));
    });

    // A filter of an older filter version is stale, the state drops it and the service its data frame
    let stale = setup.schedule(filtering(2.0));
    let newer = setup.schedule(filtering(3.0));
    let output = setup.run(setup.service.run_task(stale));
    assert!(matches!(output.borrow().as_ref(), Some(Ok(TaskOutput::Filtering(Some(_))))));
    setup.executor.run_until_stalled();
    let output = setup.run(setup.service.run_task(newer));
    assert!(matches!(output.borrow().as_ref(), Some(Ok(TaskOutput::Filtering(Some(_))))));
    setup.executor.run_until_stalled();
    assert_eq!(setup.data_frame_tables(), setup.state_data_frame_tables());
}

#[test]
fn a_new_data_search_cancels_the_running_one() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let (table_version, data_frame) = setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        (computation.version, computation.data_frame.unwrap())
    });
    let search = |request_id: u64| {
        ComputationTask::DataSearch(DataSearchTask {
            table_id: 1,
            table_version,
            input_data_frame: data_frame,
            row_number_column_name: "_rownum".into(),
            columns: vec![DataSearchColumn { column_idx: 0, column_group_idx: 2, field_name: "name".into() }],
            pattern: "a".into(),
            request_id,
        })
    };
    let (release, gate): (Sender<()>, Receiver<()>) = oneshot();
    setup.database.borrow_mut().gates.insert("Data search", gate);
    setup
        .service
        .apply(ComputationAction::SetResultSearchPattern {
            table_id: 1,
            kind: dashql_core_runtime::compute::SearchKind::Data,
            pattern: "a".into(),
        })
        .unwrap();
    let first = setup.schedule(search(1));
    let first_output = setup.run(setup.service.run_task(first));
    assert!(first_output.borrow().is_none());
    assert!(setup.service.is_running(first));

    // The next search aborts the first one, its run is cancelled and fails
    setup
        .service
        .apply(ComputationAction::SetResultSearchPattern {
            table_id: 1,
            kind: dashql_core_runtime::compute::SearchKind::Data,
            pattern: "b".into(),
        })
        .unwrap();
    setup.executor.run_until_stalled();
    assert!(!setup.service.is_running(first));
    assert_eq!(setup.database.borrow().cancelled.len(), 1);
    let error = first_output.borrow_mut().take().expect("the first search ended").unwrap_err();
    assert!(error.to_string().contains("cancelled"), "{error}");
    drop(release);

    let second = setup.schedule(search(2));
    let output = setup.run(setup.service.run_task(second));
    let Some(Ok(TaskOutput::DataSearch(table))) = output.borrow_mut().take() else { panic!("a data search") };
    assert_eq!(table.request_id, 2);
    setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        assert_eq!(computation.data_search.matching_rows, Some(1));
    });
    setup.executor.run_until_stalled();
    assert_eq!(setup.data_frame_tables(), setup.state_data_frame_tables());
}

#[test]
fn a_run_that_is_cancelled_by_its_id_drops_its_future() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let (table_version, data_frame) = setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        (computation.version, computation.data_frame.unwrap())
    });
    let search = ComputationTask::DataSearch(DataSearchTask {
        table_id: 1,
        table_version,
        input_data_frame: data_frame,
        row_number_column_name: "_rownum".into(),
        columns: vec![DataSearchColumn { column_idx: 0, column_group_idx: 2, field_name: "name".into() }],
        pattern: "a".into(),
        request_id: 1,
    });
    let (_release, gate): (Sender<()>, Receiver<()>) = oneshot();
    setup.database.borrow_mut().gates.insert("Data search", gate);
    setup
        .service
        .apply(ComputationAction::SetResultSearchPattern {
            table_id: 1,
            kind: dashql_core_runtime::compute::SearchKind::Data,
            pattern: "a".into(),
        })
        .unwrap();
    let task = setup.schedule(search);
    let output = setup.run(setup.service.run_task(task));
    assert!(output.borrow().is_none());
    let run = *setup.database.borrow().runs.last().unwrap();
    // A stopped query of the run cancels the run in Rust, not only the calls of the host
    assert!(setup.service.cancel_run(run));
    assert!(!setup.service.cancel_run(run));
    setup.executor.run_until_stalled();
    assert!(!setup.service.is_running(task));
    assert_eq!(setup.database.borrow().cancelled, [run]);
    let error = output.borrow_mut().take().expect("the task ended").unwrap_err();
    assert!(error.to_string().contains("cancelled"), "{error}");
    // The task ends cancelled, not failed
    setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        let search = computation.tasks.data_search.as_ref().expect("the task");
        assert_eq!(search.progress.status, TaskStatus::Cancelled);
        assert!(search.progress.failed_at.is_some());
        assert_eq!(state.scheduler_tasks().count(), 0);
    });
}

#[test]
fn a_task_whose_call_the_host_cancelled_ends_cancelled() {
    let setup = setup(analysis_answer);
    setup.database.borrow_mut().cancels.insert("Column aggregation");
    let error = setup.analyze().unwrap_err();
    assert!(error.to_string().contains("cancelled"), "{error}");
    setup.executor.run_until_stalled();
    setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        let cancelled = computation.tasks.column_aggregation.get(1).and_then(Option::as_ref).expect("the task");
        assert_eq!(cancelled.progress.status, TaskStatus::Cancelled);
        assert_eq!(state.scheduler_tasks().count(), 0);
    });
    // Its data frame goes like the one of a failed task
    assert_eq!(setup.data_frame_tables(), setup.state_data_frame_tables());
}

#[test]
fn deleting_a_computation_cancels_its_runs_and_drops_its_data_frames() {
    let setup = setup(analysis_answer);
    let (_release, gate): (Sender<()>, Receiver<()>) = oneshot();
    setup.database.borrow_mut().gates.insert("System column computation", gate);
    let handle = setup.result_handle();
    let analysis = setup.run(setup.service.analyze_table(
        1,
        shape(&result()),
        handle,
        None,
        None,
        AnalyzeTableOptions::default(),
        CancellationToken::new(),
    ));
    assert!(analysis.borrow().is_none());

    setup.apply(ComputationAction::DeleteComputation { table_id: 1 });
    setup.executor.run_until_stalled();
    assert!(analysis.borrow().as_ref().is_some_and(|result| result.is_err()));
    assert_eq!(setup.database.borrow().cancelled.len(), 1);
    assert!(setup.service.read(|state| state.computation(1).is_none() && state.data_frames().is_empty()));
    assert!(setup.data_frame_tables().is_empty());
}

// The requests of the app

fn score_ascending() -> Vec<OrderByConstraint> {
    vec![OrderByConstraint { field: "score".into(), ascending: Some(true), nulls_first: Some(false) }]
}

/// The tasks of a computation that ran, by title
fn created(setup: &Setup, title: &str) -> usize {
    let suffix = format!("({title})");
    setup.database.borrow().calls.iter().filter(|call| call.starts_with("create") && call.ends_with(&suffix)).count()
}

#[test]
fn a_selection_filters_the_rows_and_orders_them_again() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();

    // An ordering runs once, asking again for the same ordering runs nothing
    setup.service.order_by(1, score_ascending()).unwrap();
    setup.executor.run_until_stalled();
    setup.service.order_by(1, score_ascending()).unwrap();
    setup.executor.run_until_stalled();
    assert_eq!(created(&setup, "Table ordering"), 1);
    assert!(setup.service.read(|state| state.computation(1).unwrap().ordering_table.is_some()));

    // A range of the histogram of the score filters the rows, the ordering follows the filter
    setup.service.histogram_filter(1, 1, Some((0.0, 1.0))).unwrap();
    setup.service.histogram_filter(1, 1, Some((0.0, 1.0))).unwrap();
    setup.executor.run_until_stalled();
    assert_eq!(created(&setup, "Table filtering"), 1);
    assert_eq!(created(&setup, "Table ordering"), 2);
    setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        let filter = computation.filter_table.as_ref().expect("a filter");
        assert_eq!(filter.table.rows(), 2);
        let ordering = computation.ordering_table.as_ref().expect("an ordering");
        assert!(ordering.version.filter_matches(filter.version));
        assert!(computation.filtered_column_aggregate_outdated(1));
    });

    // The summary of the score over the selected rows, once
    setup.service.request_filtered_column_aggregation(1, 1).unwrap();
    setup.service.request_filtered_column_aggregation(1, 1).unwrap();
    setup.executor.run_until_stalled();
    assert_eq!(created(&setup, "Filtered column aggregation"), 1);
    setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        assert!(computation.filtered_column_aggregate(1).is_some());
        assert!(!computation.filtered_column_aggregate_outdated(1));
    });

    // Clearing the selection drops the filter and orders all rows again
    setup.service.clear_cross_filters(1).unwrap();
    setup.executor.run_until_stalled();
    assert_eq!(created(&setup, "Table ordering"), 3);
    setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        assert!(computation.filter_table.is_none());
        assert!(computation.ordering_table.is_some());
    });

    // A frequent value of the name selects, selecting it again clears it
    setup.service.most_frequent_value_filter(1, 2, Some(1)).unwrap();
    assert_eq!(setup.service.read(|state| state.computation(1).unwrap().cross_filters.column_filters.len()), 1);
    setup.service.most_frequent_value_filter(1, 2, Some(1)).unwrap();
    assert!(setup.service.read(|state| state.computation(1).unwrap().cross_filters.column_filters.is_empty()));

    // A click adds a value to the selection and removes it again, null clears the selection
    let selected = |setup: &Setup| {
        setup.service.read(|state| state.computation(1).unwrap().cross_filters.most_frequent_values(2).to_vec())
    };
    assert!(setup.service.most_frequent_value_filter(1, 2, Some(2)).unwrap().changed);
    assert!(setup.service.most_frequent_value_filter(1, 2, Some(1)).unwrap().changed);
    assert_eq!(selected(&setup), vec![1, 2]);
    assert!(setup.service.most_frequent_value_filter(1, 2, Some(2)).unwrap().changed);
    assert_eq!(selected(&setup), vec![1]);
    assert!(setup.service.most_frequent_value_filter(1, 2, Some(3)).unwrap().changed);
    assert!(setup.service.most_frequent_value_filter(1, 2, None).unwrap().changed);
    assert!(!setup.service.most_frequent_value_filter(1, 2, None).unwrap().changed);
    assert!(selected(&setup).is_empty());

    // An empty ordering clears it
    setup.service.order_by(1, Vec::new()).unwrap();
    setup.executor.run_until_stalled();
    assert!(setup.service.read(|state| state.computation(1).unwrap().ordering_table.is_none()));
    setup.executor.run_until_stalled();
    assert_eq!(setup.data_frame_tables(), setup.state_data_frame_tables());
}

#[test]
fn searches_run_once_the_data_frame_is_there() {
    let setup = setup(analysis_answer);
    let (release, gate): (Sender<()>, Receiver<()>) = oneshot();
    setup.database.borrow_mut().gates.insert("System column computation", gate);
    let handle = setup.result_handle();
    let analysis = setup.run(setup.service.analyze_table(
        1,
        shape(&result()),
        handle,
        None,
        None,
        AnalyzeTableOptions::default(),
        CancellationToken::new(),
    ));

    // The searches wait for the data frame with the system columns
    setup.service.set_search_pattern(1, SearchKind::Data, "a".into()).unwrap();
    setup.service.set_search_pattern(1, SearchKind::Columns, "nam".into()).unwrap();
    setup.executor.run_until_stalled();
    assert_eq!(created(&setup, "Data search"), 0);
    release.send(());
    setup.executor.run_until_stalled();
    assert!(analysis.borrow().as_ref().is_some_and(|result| result.is_ok()));
    assert_eq!(created(&setup, "Data search"), 1);
    setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        assert_eq!(computation.data_search.matching_rows, Some(1));
        assert!(!computation.data_search.pending);
        assert_eq!(computation.column_search.matching_column_groups, Some(vec![2]));
        assert!(computation.filtered_column_aggregate_outdated(1));
    });

    // With a filter and a data search the summary over the selected rows counts their intersection
    setup.service.histogram_filter(1, 1, Some((0.0, 1.0))).unwrap();
    setup.executor.run_until_stalled();
    setup.service.request_filtered_column_aggregation(1, 1).unwrap();
    setup.executor.run_until_stalled();
    assert!(setup.database.borrow().queries.iter().any(|sql| sql.starts_with("SELECT count(*)")));
    assert_eq!(created(&setup, "Filtered column aggregation"), 1);

    // Ending the searches
    setup.service.set_search_pattern(1, SearchKind::Data, String::new()).unwrap();
    setup.service.set_search_pattern(1, SearchKind::Columns, String::new()).unwrap();
    setup.executor.run_until_stalled();
    setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        assert!(computation.data_search_table.is_none());
        assert!(computation.column_search.matching_column_groups.is_none());
    });
    setup.executor.run_until_stalled();
    assert_eq!(setup.data_frame_tables(), setup.state_data_frame_tables());
}

#[test]
fn an_ordering_to_wait_for_skips_unknown_fields() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let unknown = vec![OrderByConstraint { field: "gone".into(), ascending: None, nulls_first: None }];
    let output = setup.run(setup.service.order_by_and_wait(1, unknown));
    assert!(matches!(output.borrow().as_ref(), Some(Ok(()))));
    assert_eq!(created(&setup, "Table ordering"), 0);
    let output = setup.run(setup.service.order_by_and_wait(1, score_ascending()));
    assert!(matches!(output.borrow().as_ref(), Some(Ok(()))));
    assert!(setup.service.read(|state| state.computation(1).unwrap().ordering_table.is_some()));
}

#[test]
fn requests_of_an_unknown_computation_change_nothing() {
    let setup = setup(analysis_answer);
    assert!(!setup.service.order_by(7, score_ascending()).unwrap().changed);
    assert!(!setup.service.histogram_filter(7, 1, Some((0.0, 1.0))).unwrap().changed);
    assert!(!setup.service.most_frequent_value_filter(7, 2, Some(1)).unwrap().changed);
    assert!(!setup.service.set_search_pattern(7, SearchKind::Data, "a".into()).unwrap().changed);
    setup.service.request_filtered_column_aggregation(7, 1).unwrap();
    assert!(!setup.service.delete_computation(7).unwrap().changed);
    setup.executor.run_until_stalled();
    assert!(setup.database.borrow().calls.is_empty());
}

#[test]
fn previews_the_first_rows_of_a_result_from_its_data_frame() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let data_frame =
        setup.service.read(|state| state.computation(1).and_then(|computation| computation.data_frame)).unwrap();
    let output = setup.run(setup.service.preview(1, 0, 2, false));
    let ipc = output.borrow_mut().take().expect("the preview finished").unwrap();
    assert!(ResultTable::from_ipc_stream(&ipc).is_ok());
    // The fields of the result in the order of its rows, without the system columns
    let queries = setup.database.borrow().queries.clone();
    let preview = queries.last().expect("a preview query");
    assert!(
        preview.contains(&format!(r#"FROM "__df_{data_frame}" WHERE "_rownum" > 0 AND "_rownum" <= 2"#)),
        "{preview}"
    );
    assert!(preview.contains(r#"SELECT "score", "name" FROM"#), "{preview}");
    assert!(preview.contains(r#"ORDER BY "_rownum""#), "{preview}");
    assert!(preview.ends_with("LIMIT 2"), "{preview}");
}

#[test]
fn previews_the_rows_of_a_result_from_an_offset_with_their_row_numbers() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let output = setup.run(setup.service.preview(1, 3, 2, true));
    output.borrow_mut().take().expect("the preview finished").unwrap();
    // The row numbers are the positions of the rows, the preview reads the positions after the offset
    let queries = setup.database.borrow().queries.clone();
    let preview = queries.last().expect("a preview query");
    assert!(preview.contains(r#"WHERE "_rownum" > 3 AND "_rownum" <= 5"#), "{preview}");
    // The row numbers follow the fields
    assert!(preview.contains(r#"SELECT "score", "name", "_rownum" FROM"#), "{preview}");
    assert!(preview.ends_with("LIMIT 2"), "{preview}");
}

#[test]
fn copies_a_result_into_a_parquet_file_from_its_data_frame() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let data_frame =
        setup.service.read(|state| state.computation(1).and_then(|computation| computation.data_frame)).unwrap();
    let output = setup.run(setup.service.export_parquet(1, "/mnt/external/export's/result.parquet".to_string()));
    output.borrow_mut().take().expect("the export finished").unwrap();
    // All rows in the order of the result, the fields without the system columns, the path quoted
    let queries = setup.database.borrow().queries.clone();
    let copy = queries.last().expect("a copy");
    assert!(copy.starts_with("COPY ("), "{copy}");
    assert!(copy.contains(&format!(r#"SELECT "score", "name" FROM "__df_{data_frame}""#)), "{copy}");
    assert!(copy.contains(r#"ORDER BY "_rownum""#), "{copy}");
    assert!(!copy.contains("LIMIT"), "{copy}");
    assert!(copy.ends_with("TO '/mnt/external/export''s/result.parquet' WITH (format => 'parquet')"), "{copy}");
}

#[test]
fn reads_windows_of_the_rows_that_show() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let data_frame =
        setup.service.read(|state| state.computation(1).and_then(|computation| computation.data_frame)).unwrap();
    let read = |offset: u64, limit: u64| {
        let output = setup.run(setup.service.read_rows(1, offset, limit));
        let window = output.borrow_mut().take().expect("the read finished").unwrap();
        assert!(ResultTable::from_ipc_stream(&window.ipc).is_ok());
        let sql = setup.database.borrow().queries.last().cloned().expect("a read");
        (window.rows, sql)
    };

    // Without an ordering, a filter or a search the row numbers are the positions of the rows
    let (rows, sql) = read(2, 2);
    assert_eq!(rows, 4);
    assert!(sql.starts_with("WITH"), "{sql}");
    assert!(sql.contains(&format!(r#"FROM "__df_{data_frame}" WHERE "_rownum" > 2 AND "_rownum" <= 4"#)), "{sql}");
    assert!(sql.contains(r#"SELECT "score", "name", "_rownum" FROM"#), "{sql}");
    assert!(sql.ends_with("ORDER BY \"_rownum\" ASC NULLS LAST\nLIMIT 2"), "{sql}");

    // An ordering orders the rows that it holds, the row numbers keep equal rows in the order of the result
    setup.service.order_by(1, score_ascending()).unwrap();
    setup.executor.run_until_stalled();
    let ordering = setup.service.read(|state| state.computation(1).unwrap().ordering_table.clone()).unwrap();
    let (rows, sql) = read(2, 2);
    assert_eq!(rows, 4);
    assert!(sql.contains(&format!(r#"IN (SELECT "_rownum" FROM "__df_{}")"#, ordering.data_frame)), "{sql}");
    assert!(sql.ends_with("ORDER BY \"score\" ASC NULLS LAST, \"_rownum\" ASC NULLS LAST\nLIMIT 2\nOFFSET 2"), "{sql}");
    setup.service.order_by(1, Vec::new()).unwrap();
    setup.executor.run_until_stalled();

    // A filter shows the rows that pass it
    setup.service.histogram_filter(1, 1, Some((0.0, 1.0))).unwrap();
    setup.executor.run_until_stalled();
    let filter = setup.service.read(|state| state.computation(1).unwrap().filter_table.clone()).unwrap();
    let (rows, sql) = read(0, 10);
    assert_eq!(rows, 2);
    assert!(sql.contains(&format!(r#"IN (SELECT "_rownum" FROM "__df_{}")"#, filter.data_frame)), "{sql}");
    assert!(sql.ends_with("ORDER BY \"_rownum\" ASC NULLS LAST\nLIMIT 10"), "{sql}");

    // A filter and a data search show the rows that pass both, a query counts them
    setup.service.set_search_pattern(1, SearchKind::Data, "a".into()).unwrap();
    setup.executor.run_until_stalled();
    let search = setup.service.read(|state| state.computation(1).unwrap().data_search_table.clone()).unwrap();
    let (rows, sql) = read(0, 10);
    assert_eq!(rows, 1);
    assert!(sql.contains(&format!(r#"IN (SELECT "row_idx" FROM "__df_{}")"#, search.data_frame)), "{sql}");
    let queries = setup.database.borrow().queries.clone();
    let count = &queries[queries.len() - 2];
    assert!(count.starts_with("SELECT count(*) AS count FROM ("), "{count}");
}

#[test]
fn a_read_of_rows_needs_an_analyzed_result() {
    let setup = setup(analysis_answer);
    let output = setup.run(setup.service.read_rows(7, 0, 10));
    let error = output.borrow_mut().take().expect("the read finished").unwrap_err();
    assert!(error.to_string().contains("the table 7 has no computation"), "{error}");
    assert!(setup.database.borrow().queries.is_empty());
}

impl Setup {
    /// Start an analysis of the result of the tests that `stop` stops
    fn start_analysis(&self, stop: &CancellationToken) -> impl Future<Output = Result<()>> + 'static {
        let handle = self.result_handle();
        let options = AnalyzeTableOptions::default();
        self.service.analyze_table(1, shape(&result()), handle, None, None, options, stop.clone())
    }

    /// Start an analysis whose system columns wait for the returned sender
    fn start_held_analysis(&self, stop: &CancellationToken) -> (Sender<()>, Rc<RefCell<Option<Result<()>>>>) {
        let (release, gate): (Sender<()>, Receiver<()>) = oneshot();
        self.database.borrow_mut().gates.insert("System column computation", gate);
        let analysis = self.start_analysis(stop);
        (release, self.run(analysis))
    }
}

#[test]
fn an_analysis_starts_its_computation_when_it_is_called() {
    let setup = setup(analysis_answer);
    let analysis = setup.start_analysis(&CancellationToken::new());
    // The computation is there with the result as its table before the analysis ran a step
    setup.service.read(|state| {
        let computation = state.computation(1).expect("a computation");
        assert_eq!(computation.data_table.rows(), 4);
        assert!(computation.data_frame.is_none());
    });
    assert!(setup.database.borrow().calls.is_empty());
    let output = setup.run(analysis);
    assert!(matches!(output.borrow().as_ref(), Some(Ok(()))));
}

#[test]
fn a_preview_reads_the_imported_rows_while_the_system_columns_are_computed() {
    let setup = setup(analysis_answer);
    let (release, analysis) = setup.start_held_analysis(&CancellationToken::new());
    let input =
        setup.service.read(|state| state.computation(1).and_then(|computation| computation.data_frame)).unwrap();
    let preview = setup.run(setup.service.preview(1, 0, 2, false));
    assert!(preview.borrow().as_ref().is_some_and(|preview| preview.is_ok()));
    let queries = setup.database.borrow().queries.clone();
    assert!(queries.last().is_some_and(|sql| sql.contains(&format!(r#"FROM "__df_{input}""#))), "{queries:?}");
    release.send(());
    setup.executor.run_until_stalled();
    assert!(analysis.borrow().as_ref().is_some_and(|analysis| analysis.is_ok()));
}

#[test]
fn a_read_of_rows_waits_for_no_analysis_whose_future_was_dropped() {
    let setup = setup(analysis_answer);
    // The analysis started its computation, the caller drops it before its import
    drop(setup.start_analysis(&CancellationToken::new()));
    let read = setup.run(setup.service.read_rows(1, 0, 10));
    let error = read.borrow_mut().take().expect("the read finished").unwrap_err();
    assert!(error.to_string().contains("is not analyzed"), "{error}");
}

#[test]
fn a_read_of_rows_waits_for_a_newer_analysis_when_an_older_one_ends() {
    let setup = setup(analysis_answer);
    // A second analysis of the table replaces the computation of the first, then the first one ends
    let older = setup.start_analysis(&CancellationToken::new());
    let newer = setup.start_analysis(&CancellationToken::new());
    drop(older);
    // The read waits for the import of the newer analysis
    let read = setup.run(setup.service.read_rows(1, 0, 10));
    assert!(read.borrow().is_none());
    let analysis = setup.run(newer);
    assert!(analysis.borrow().as_ref().is_some_and(|analysis| analysis.is_ok()));
    let window = read.borrow_mut().take().expect("the read finished").unwrap();
    assert_eq!(window.rows, 4);
}

#[test]
fn a_read_of_rows_waits_for_the_import() {
    let setup = setup(analysis_answer);
    let (release, gate): (Sender<()>, Receiver<()>) = oneshot();
    setup.database.borrow_mut().gates.insert("Table aggregation", gate);
    let analysis = setup.run(setup.start_analysis(&CancellationToken::new()));
    let read = setup.run(setup.service.read_rows(1, 0, 10));
    // The import ran, the read doesn't wait for the statistics
    let window = read.borrow_mut().take().expect("the read finished").unwrap();
    assert_eq!(window.rows, 4);
    assert_eq!(ResultTable::from_ipc_stream(&window.ipc).unwrap().num_rows(), 4);
    release.send(());
    setup.executor.run_until_stalled();
    assert!(analysis.borrow().as_ref().is_some_and(|analysis| analysis.is_ok()));
}

#[test]
fn the_rows_of_a_result_show_when_a_step_of_its_analysis_fails() {
    let setup = setup(|title, sql| match title {
        "System column computation" => Err("invalid cast".into()),
        _ => analysis_answer(title, sql),
    });
    let error = setup.analyze().unwrap_err();
    assert!(error.to_string().contains("invalid cast"), "{error}");
    // The summaries are missing, the rows of the import are there
    let output = setup.run(setup.service.read_rows(1, 0, 10));
    let window = output.borrow_mut().take().expect("the read finished").unwrap();
    assert_eq!(window.rows, 4);
    let output = setup.run(setup.service.preview(1, 0, 2, true));
    assert!(output.borrow_mut().take().expect("the preview finished").is_ok());
}

#[test]
fn a_read_that_failed_since_its_computation_changed_reads_again() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    // A read that runs while a filter changes the rows that show, the table that it read went away meanwhile
    let (release, gate): (Sender<()>, Receiver<()>) = oneshot();
    setup.database.borrow_mut().query_gates.insert("Result rows", gate);
    let read = setup.run(setup.service.read_rows(1, 0, 10));
    setup.service.histogram_filter(1, 1, Some((0.0, 1.0))).unwrap();
    setup.executor.run_until_stalled();
    let filter = setup.service.read(|state| state.computation(1).unwrap().filter_table.clone()).unwrap();
    setup.database.borrow_mut().query_failures.insert("Result rows", "the table is gone".into());
    release.send(());
    setup.executor.run_until_stalled();
    // The read is planned again on the computation as it is now: the rows that pass the filter
    let window = read.borrow_mut().take().expect("the read finished").unwrap();
    assert_eq!(window.rows, 2);
    let queries = setup.database.borrow().queries.clone();
    let sql = queries.last().expect("a read");
    assert!(sql.contains(&format!(r#"IN (SELECT "_rownum" FROM "__df_{}")"#, filter.data_frame)), "{sql}");
}

#[test]
fn a_read_that_fails_on_an_unchanged_computation_fails() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let data_frame =
        setup.service.read(|state| state.computation(1).and_then(|computation| computation.data_frame)).unwrap();
    setup.database.borrow_mut().tables.remove(&format!("__df_{data_frame}"));
    let output = setup.run(setup.service.read_rows(1, 0, 10));
    let error = output.borrow_mut().take().expect("the read finished").unwrap_err();
    assert!(error.to_string().contains("reading the rows failed"), "{error}");
}

#[test]
fn a_stop_of_an_analysis_lets_a_read_of_rows_finish() {
    let setup = setup(analysis_answer);
    let stop = CancellationToken::new();
    let (_release, analysis) = setup.start_held_analysis(&stop);
    let (release_read, gate): (Sender<()>, Receiver<()>) = oneshot();
    setup.database.borrow_mut().query_gates.insert("Result rows", gate);
    let read = setup.run(setup.service.read_rows(1, 0, 10));
    stop.cancel();
    setup.executor.run_until_stalled();
    assert!(analysis.borrow().as_ref().is_some_and(|analysis| analysis.is_err()));
    // The step of the analysis was cancelled, the read wasn't
    assert_eq!(setup.database.borrow().cancelled.len(), 1);
    release_read.send(());
    setup.executor.run_until_stalled();
    let window = read.borrow_mut().take().expect("the read finished").unwrap();
    assert_eq!(window.rows, 4);
}

#[test]
fn a_result_that_names_two_fields_alike_is_imported_with_unique_names() {
    let setup = setup(|_, _| Err("no summaries in this test".into()));
    let result = table(vec![
        ("id", a(Int64Array::from(vec![1, 2]))),
        ("id", a(Int64Array::from(vec![3, 4]))),
        ("", a(StringArray::from(vec!["x", "y"]))),
    ]);
    let handle = setup.database.borrow_mut().keep(result.clone());
    let options = AnalyzeTableOptions::default();
    let analysis =
        setup.service.analyze_table(1, shape(&result), handle, None, None, options, CancellationToken::new());
    let output = setup.run(analysis);
    assert!(output.borrow().as_ref().is_some_and(|output| output.is_err()));
    let (data_frame, fields) = setup.service.read(|state| {
        let computation = state.computation(1).unwrap();
        (computation.data_frame.unwrap(), computation.data_table_fields.clone())
    });
    assert_eq!(fields, vec!["id", "id_1", "column_3"]);
    // The data frame and the numbered table that the grid shows have the names of the computation
    let names = |table: &ResultTable| -> Vec<String> {
        table.schema().fields().iter().map(|field| field.name().clone()).collect()
    };
    let imported = setup.database.borrow().tables.get(&format!("__df_{data_frame}")).cloned().unwrap();
    assert_eq!(names(&imported), vec!["id", "id_1", "column_3", "_rownum"]);
    let output = setup.run(setup.service.read_rows(1, 0, 10));
    let window = output.borrow_mut().take().expect("the read finished").unwrap();
    assert_eq!(window.rows, 2);
    let sql = setup.database.borrow().queries.last().cloned().unwrap();
    assert!(sql.contains(r#"SELECT "id", "id_1", "column_3", "_rownum" FROM"#), "{sql}");
}

#[test]
fn a_stopped_analysis_keeps_its_computation_with_what_it_computed() {
    let setup = setup(analysis_answer);
    let stop = CancellationToken::new();
    let (_release, analysis) = setup.start_held_analysis(&stop);
    let preview = setup.run(setup.service.preview(1, 0, 2, false));
    stop.cancel();
    setup.executor.run_until_stalled();
    let error = analysis.borrow_mut().take().expect("the analysis ended").unwrap_err();
    assert!(error.to_string().contains("cancelled"), "{error}");
    // The step that ran ended cancelled, no step started after it
    assert_eq!(setup.database.borrow().cancelled.len(), 1);
    assert_eq!(created(&setup, "Column aggregation"), 0);
    setup.service.read(|state| {
        let computation = state.computation(1).expect("the computation stays");
        assert!(computation.table_aggregation.is_some());
        let status = computation.tasks.system_columns.as_ref().map(|task| task.progress.status);
        assert_eq!(status, Some(TaskStatus::Cancelled));
    });
    // A preview reads the rows that were imported
    assert!(preview.borrow_mut().take().expect("the preview ended").is_ok());
}

#[test]
fn an_analysis_that_is_stopped_before_its_first_step_only_imports_the_result() {
    let setup = setup(analysis_answer);
    let stop = CancellationToken::new();
    let analysis = setup.start_analysis(&stop);
    stop.cancel();
    let output = setup.run(analysis);
    assert!(output.borrow().as_ref().is_some_and(|output| output.is_err()));
    let calls = setup.database.borrow().calls.clone();
    assert!(calls.len() == 1 && calls[0].starts_with("import "), "{calls:?}");
    // The grid of the result reads its rows
    let read = setup.run(setup.service.read_rows(1, 0, 10));
    assert_eq!(read.borrow_mut().take().expect("the read finished").unwrap().rows, 4);
}

#[test]
fn a_stop_of_an_analysis_lets_its_import_finish() {
    let setup = setup(analysis_answer);
    let (release, gate): (Sender<()>, Receiver<()>) = oneshot();
    setup.database.borrow_mut().gates.insert("Table import", gate);
    let stop = CancellationToken::new();
    let analysis = setup.run(setup.start_analysis(&stop));
    // A read waits for the import, e.g. the grid of a result whose workbook run was stopped
    let read = setup.run(setup.service.read_rows(1, 0, 10));
    stop.cancel();
    setup.executor.run_until_stalled();
    assert!(setup.database.borrow().cancelled.is_empty());
    release.send(());
    setup.executor.run_until_stalled();
    let error = analysis.borrow_mut().take().expect("the analysis ended").unwrap_err();
    assert!(error.to_string().contains("cancelled"), "{error}");
    // No step after the import ran, the rows are there
    let calls = setup.database.borrow().calls.clone();
    assert!(calls.len() == 1 && calls[0].starts_with("import "), "{calls:?}");
    assert_eq!(read.borrow_mut().take().expect("the read finished").unwrap().rows, 4);
}

#[test]
fn a_preview_needs_an_analyzed_result() {
    let setup = setup(analysis_answer);
    let output = setup.run(setup.service.preview(7, 0, 10, false));
    let error = output.borrow_mut().take().expect("the preview finished").unwrap_err();
    assert!(error.to_string().contains("the table 7 has no computation"), "{error}");
    assert!(setup.database.borrow().queries.is_empty());
}

#[test]
fn keeps_the_numbered_result_and_reads_no_rows_of_the_system_columns() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    setup.executor.run_until_stalled();
    // The table of the computation is the numbered result that the import kept, the result went back to the host
    let data_table = setup.service.read(|state| state.computation(1).unwrap().data_table.clone());
    assert_eq!(data_table.rows(), 4);
    assert!(data_table.schema.field_with_name("_rownum").is_ok());
    let database = setup.database.borrow();
    assert!(database.objects.contains_key(&data_table.id));
    assert_eq!(database.objects.len(), 1, "the numbered result is the one table of the host");
    // The analysis reads the statistics and the summaries, no rows of the system columns
    assert!(!database.queries.iter().any(|sql| sql.contains("_rownum")), "{:?}", database.queries);
}

// What the host keeps: a table goes with its last holder, once

/// The table of the filter of the computation: its data frame and its handle
fn filter_of(setup: &Setup) -> (DataFrameId, u32) {
    setup.computation(|computation| {
        let filter = computation.filter_table.as_ref().expect("a filter");
        (filter.data_frame, filter.table.id)
    })
}

#[test]
fn a_running_task_keeps_the_tables_that_its_computation_let_go_of() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    setup.select_bins(0.0, 1.0);
    let (data_frame, handle) = filter_of(&setup);

    // The summary over the selected rows reads the table of the filter, the computation and the task share it
    let held = setup.hold("Filtered column aggregation");
    setup.service.request_filtered_column_aggregation(1, 1).unwrap();
    setup.executor.run_until_stalled();
    assert!(setup.request(setup.service.clear_cross_filters(1)));
    assert!(setup.computation(|computation| computation.filter_table.is_none()));
    assert!(setup.has_data_frame(data_frame), "the task that runs reads the filter");
    assert!(setup.database.borrow().handles.contains(&handle));

    // The task computed the summary for a filter that is gone: it is dropped with its tables
    setup.release(held);
    setup.computation(|computation| {
        assert!(computation.filtered_column_aggregate(1).is_none());
        assert!(!computation.filtered_column_aggregate_outdated(1));
    });
    assert_eq!(setup.data_frame_tables(), setup.state_data_frame_tables());
    assert_eq!(setup.database.borrow().handles, setup.service.read(|state| state.arrow_tables()));
    setup.delete();
}

#[test]
fn a_computation_keeps_the_tables_that_a_task_read() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    setup.select_bins(0.0, 1.0);
    let (data_frame, handle) = filter_of(&setup);
    setup.service.request_filtered_column_aggregation(1, 1).unwrap();
    setup.executor.run_until_stalled();
    assert!(setup.computation(|computation| computation.filtered_column_aggregate(1).is_some()));
    // The task ended, the filter is the one of the computation
    assert!(setup.has_data_frame(data_frame));
    assert!(setup.database.borrow().handles.contains(&handle));
    setup.delete();
}

#[test]
fn deleting_a_computation_while_tasks_run_releases_everything() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    setup.select_bins(0.0, 1.0);
    let _summary = setup.hold("Filtered column aggregation");
    let _search = setup.hold("Data search");
    let _columns = setup.hold_query("Column search");
    let _rows = setup.hold_query("Result rows");
    setup.service.request_filtered_column_aggregation(1, 1).unwrap();
    setup.search("a");
    assert!(setup.request(setup.service.set_search_pattern(1, SearchKind::Columns, "nam".into())));
    let read = setup.run(setup.service.read_rows(1, 0, 10));
    setup.delete();
    assert_eq!(setup.database.borrow().cancelled.len(), 4);
    let error = read.borrow_mut().take().expect("the read ended").unwrap_err();
    assert!(error.to_string().contains("cancelled"), "{error}");
    // Nothing comes back
    assert!(!setup.request(setup.service.delete_computation(1)));
    assert!(setup.service.read(|state| state.computation(1).is_none()));
}

#[test]
fn deleting_a_computation_during_its_import_releases_the_result() {
    let setup = setup(analysis_answer);
    let _held = setup.hold("Table import");
    let analysis = setup.run(setup.start_analysis(&CancellationToken::new()));
    assert!(analysis.borrow().is_none());
    setup.delete();
    assert!(analysis.borrow().as_ref().is_some_and(|analysis| analysis.is_err()));
}

#[test]
fn a_later_result_of_a_table_replaces_the_computation_with_its_tasks() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let held = setup.hold("Table filtering");
    setup.select_bins(0.0, 1.0);
    // The filtering of the first result ends in the same turn as the second result arrives
    held.send(());
    let analysis = setup.run(setup.start_analysis(&CancellationToken::new()));
    assert!(analysis.borrow().as_ref().is_some_and(|analysis| analysis.is_ok()));
    setup.computation(|computation| {
        assert!(computation.filter_table.is_none());
        assert!(computation.cross_filters.column_filters.is_empty());
    });
    assert_eq!(setup.database.borrow().cancelled.len(), 1);
    assert_eq!(setup.data_frame_tables(), setup.state_data_frame_tables());
    assert_eq!(setup.database.borrow().handles, setup.service.read(|state| state.arrow_tables()));
    setup.delete();
}

// Results that arrive late, and the order in which results show

#[test]
fn an_ordering_of_an_older_filter_version_is_dropped() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let held = setup.hold("Table ordering");
    assert!(setup.request(setup.service.order_by(1, score_ascending())));
    let outdated = setup.database.borrow().calls.iter().rev().find_map(|call| data_frame_of(call)).unwrap();
    // The filter arrives first, the rows are ordered again for it
    setup.select_bins(0.0, 1.0);
    setup.release(held);
    assert_eq!(created(&setup, "Table ordering"), 2);
    setup.computation(|computation| {
        let ordering = computation.ordering_table.as_ref().expect("an ordering");
        assert_ne!(ordering.data_frame, outdated);
        assert!(ordering.version.filter_matches(computation.version));
        assert_eq!(computation.tasks.ordering.as_ref().unwrap().progress.status, TaskStatus::Succeeded);
    });
    assert!(!setup.has_data_frame(outdated));
    assert_eq!(setup.database.borrow().handles, setup.service.read(|state| state.arrow_tables()));
    setup.delete();
}

#[test]
fn a_newer_filter_replaces_the_one_that_shows_once_it_is_there() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    setup.request(setup.service.order_by(1, score_ascending()));
    setup.select_bins(0.0, 1.0);
    setup.service.request_filtered_column_aggregation(1, 1).unwrap();
    setup.executor.run_until_stalled();
    let (first, _) = filter_of(&setup);

    // While the next filtering runs the rows, their order and the summaries of the last one show
    let held = setup.hold("Table filtering");
    setup.select_bins(1.0, 2.0);
    let shows = |setup: &Setup| {
        setup.computation(|computation| {
            (
                computation.filter_table.as_ref().map(|filter| filter.data_frame),
                computation.ordering_table.is_some(),
                computation.filtered_column_aggregate(1).is_some(),
                computation.filtered_column_aggregate_outdated(1),
            )
        })
    };
    assert_eq!(shows(&setup), (Some(first), true, true, false));
    assert_eq!(setup.computation(|c| c.tasks.filtering.as_ref().unwrap().progress.status), TaskStatus::Running);
    let read = setup.run(setup.service.read_rows(1, 0, 10));
    assert!(read.borrow_mut().take().expect("the read finished").is_ok());

    // Selections that change while the filtering runs wait for it, the last one is filtered then
    setup.select_bins(2.0, 3.0);
    setup.select_bins(3.0, 4.0);
    let ordering = setup.hold("Table ordering");
    let latest = setup.hold("Table filtering");
    setup.release(held);
    let (second, _) = filter_of(&setup);
    assert_ne!(first, second, "the filter that ran shows although a newer one is computed");
    assert_eq!(shows(&setup), (Some(second), false, true, true));
    setup.release(latest);
    setup.release(ordering);
    assert_eq!(created(&setup, "Table filtering"), 3);
    let (third, _) = filter_of(&setup);
    assert_eq!(shows(&setup), (Some(third), true, true, true));
    assert!(!setup.has_data_frame(second));
    setup.delete();
}

#[test]
fn a_superseded_data_search_changes_nothing() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    setup.search("a");
    let held = setup.hold("Data search");
    setup.search("b");
    // The matches of the applied search show while the next one runs
    let search = |setup: &Setup| {
        setup.computation(|computation| {
            let search = &computation.data_search;
            assert_eq!(search.error, None);
            (search.applied_pattern.clone(), search.pending, computation.data_search_table.as_ref().unwrap().request_id)
        })
    };
    assert_eq!(search(&setup), ("a".to_string(), true, 1));
    // The search ends in the same turn as the next one is requested
    held.send(());
    let latest = setup.hold("Data search");
    setup.search("c");
    assert_eq!(setup.database.borrow().cancelled.len(), 1);
    assert_eq!(search(&setup), ("a".to_string(), true, 1));
    setup.release(latest);
    assert_eq!(search(&setup), ("c".to_string(), false, 3));
    assert_eq!(setup.data_frame_tables(), setup.state_data_frame_tables());
    setup.delete();
}

#[test]
fn a_superseded_column_search_changes_nothing() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let _held = setup.hold_query("Column search");
    let search = |pattern: &str| setup.service.set_search_pattern(1, SearchKind::Columns, pattern.into());
    assert!(setup.request(search("na")));
    let latest = setup.hold_query("Column search");
    assert!(setup.request(search("nam")));
    assert_eq!(setup.database.borrow().cancelled.len(), 1);
    setup.computation(|computation| {
        assert!(computation.column_search.pending);
        assert_eq!(computation.column_search.error, None);
    });
    setup.release(latest);
    setup.computation(|computation| {
        assert_eq!(computation.column_search.applied_pattern, "nam");
        assert_eq!(computation.column_search.matching_column_groups, Some(vec![2]));
    });
    setup.delete();
}

#[test]
fn the_results_of_an_analysis_show_as_they_arrive() {
    let setup = setup(analysis_answer);
    let import = setup.hold("Table import");
    let _analysis = setup.run(setup.start_analysis(&CancellationToken::new()));
    let arrived = |setup: &Setup| {
        setup.computation(|computation| {
            (
                computation.data_frame.is_some(),
                computation.table_aggregation.is_some(),
                computation.row_number_column_group.is_some(),
                computation.column_aggregates.iter().flatten().count(),
            )
        })
    };
    assert_eq!(arrived(&setup), (false, false, false, 0));
    let statistics = setup.hold("Table aggregation");
    setup.release(import);
    assert_eq!(arrived(&setup), (true, false, false, 0));
    let system_columns = setup.hold("System column computation");
    setup.release(statistics);
    assert_eq!(arrived(&setup), (true, true, false, 0));
    let summary = setup.hold("Column aggregation");
    setup.release(system_columns);
    assert_eq!(arrived(&setup), (true, true, true, 0));
    let status = setup.computation(|c| c.tasks.column_aggregation[1].as_ref().map(|task| task.progress.status));
    assert_eq!(status, Some(TaskStatus::Running));
    setup.release(summary);
    assert_eq!(arrived(&setup), (true, true, true, 2));
    setup.delete();
}

// Errors

#[test]
fn a_failed_filtering_shows_its_error_and_keeps_the_rows() {
    // Hyper fails the filtering of the bins from 2
    let setup = setup(|title, sql| match title {
        "Table filtering" if sql.contains(">= 2") => Err("out of memory".into()),
        _ => analysis_answer(title, sql),
    });
    setup.analyze().unwrap();
    setup.select_bins(0.0, 1.0);
    let filter = filter_of(&setup);
    setup.select_bins(2.0, 3.0);
    setup.computation(|computation| {
        let progress = &computation.tasks.filtering.as_ref().unwrap().progress;
        assert_eq!(progress.status, TaskStatus::Failed);
        assert_eq!(progress.failed_with_error.as_deref(), Some("Failed to filter table: out of memory"));
        assert!(progress.failed_at.is_some() && progress.completed_at.is_none());
    });
    assert_eq!(filter_of(&setup), filter);
    assert_eq!(setup.data_frame_tables(), setup.state_data_frame_tables());
    // The failed filtering doesn't run again on its own, the next selection does
    assert_eq!(created(&setup, "Table filtering"), 2);
    setup.select_bins(1.0, 2.0);
    assert_ne!(filter_of(&setup), filter);
    let status = setup.computation(|computation| computation.tasks.filtering.as_ref().unwrap().progress.status);
    assert_eq!(status, TaskStatus::Succeeded);
    setup.delete();
}

#[test]
fn a_failed_search_shows_its_error_and_drops_the_matches() {
    let setup = setup(|title, sql| match title {
        "Data search" if sql.contains("%b%") => Err("out of memory".into()),
        _ => analysis_answer(title, sql),
    });
    setup.analyze().unwrap();
    setup.search("a");
    setup.search("b");
    setup.computation(|computation| {
        assert_eq!(computation.data_search.error.as_deref(), Some("Failed to search table data: out of memory"));
        assert!(!computation.data_search.pending);
        assert!(computation.data_search_table.is_none());
        assert_eq!(computation.tasks.data_search.as_ref().unwrap().progress.status, TaskStatus::Failed);
    });
    assert_eq!(setup.data_frame_tables(), setup.state_data_frame_tables());

    setup.database.borrow_mut().query_failures.insert("Column search", "bad pattern".into());
    assert!(setup.request(setup.service.set_search_pattern(1, SearchKind::Columns, "nam".into())));
    setup.computation(|computation| {
        assert_eq!(computation.column_search.error.as_deref(), Some("the column search failed: bad pattern"));
        assert!(!computation.column_search.pending);
    });
    setup.delete();
}

#[test]
fn a_filtering_that_the_host_cancelled_runs_again_for_the_next_selection() {
    let setup = setup(analysis_answer);
    setup.analyze().unwrap();
    let _held = setup.hold("Table filtering");
    setup.select_bins(0.0, 1.0);
    let run = *setup.database.borrow().runs.last().unwrap();
    assert!(setup.service.cancel_run(run));
    setup.executor.run_until_stalled();
    setup.computation(|computation| {
        let progress = &computation.tasks.filtering.as_ref().unwrap().progress;
        assert_eq!(progress.status, TaskStatus::Cancelled);
        assert_eq!(progress.failed_with_error.as_deref(), Some("Table filtering was cancelled"));
        assert!(computation.filter_table.is_none());
    });
    assert_eq!(created(&setup, "Table filtering"), 1);
    setup.select_bins(1.0, 2.0);
    assert!(setup.computation(|computation| computation.filter_table.is_some()));
    setup.delete();
}
