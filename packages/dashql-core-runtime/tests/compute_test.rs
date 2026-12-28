//! Tests of the computations of result tables: which results a computation takes and what it holds.
//!
//! A test hands results to a computation like the service and reads what was released from the queue: a table is queued
//! once its last holder is gone, a result that the computation refuses right away.

use std::sync::Arc;

use arrow_schema::Schema;
use dashql_core_runtime::compute::cross_filters::{CrossFilterPredicate, CrossFilters};
use dashql_core_runtime::compute::release_queue::{DataFrame, ReleaseQueue};
use dashql_core_runtime::compute::types::{
    ArrowTable, ColumnAggregate, ColumnAggregationTask, ColumnGroup, ColumnStatsFields, ColumnSummary, ComputationTask,
    ComputationVersion, DataFrameId, DataSearchTable, DataSearchTask, FilterOp, FilterTable, FilteredColumnAggregate,
    FilteredColumnAggregationTask, OrderByConstraint, OrderingTable, OrdinalColumnGroup, RowFilter,
    RowNumberColumnGroup, ScalarFilter, StringColumnGroup, SystemColumnsTask, TableAggregation, TableAggregationTask,
    TableFilteringTask, TableId, TableOrderingTask, TaskId, TaskStatus,
};
use dashql_core_runtime::compute::{ComputationState, SearchKind, TableComputation};
use dashql_core_runtime::handles::Handle;

/// The time of the results
const NOW: i64 = 1_000;
/// The result table of the tests
const INPUT_TABLE: Handle = 100;
/// The data frame of its import
const INPUT_FRAME: DataFrameId = 1;

/// The score column, ordinal
fn score() -> OrdinalColumnGroup {
    OrdinalColumnGroup {
        input_field_name: "score".into(),
        input_field_type: "Float64".into(),
        input_field_nullable: true,
        stats_fields: Some(ColumnStatsFields {
            count_field_name: "_1_count".into(),
            distinct_count_field_name: None,
            min_aggregate_field_name: Some("_1_min".into()),
            max_aggregate_field_name: Some("_1_max".into()),
        }),
        bin_field_name: None,
        bin_count: 10,
    }
}

/// The column groups of the result table: the row numbers and the score
fn input_columns() -> Vec<ColumnGroup> {
    vec![
        ColumnGroup::RowNumber(RowNumberColumnGroup { row_number_field_name: "rowNumber".into() }),
        ColumnGroup::Ordinal(score()),
    ]
}

/// A string column with value ids
fn category() -> StringColumnGroup {
    StringColumnGroup {
        input_field_name: "category".into(),
        input_field_type: "Utf8".into(),
        input_field_nullable: true,
        stats_fields: None,
        value_id_field_name: Some("_category_id".into()),
    }
}

/// An ordinal column with bins
fn binned(name: &str, bin_field_name: Option<&str>) -> OrdinalColumnGroup {
    OrdinalColumnGroup {
        input_field_name: name.into(),
        input_field_type: "Float64".into(),
        input_field_nullable: false,
        stats_fields: None,
        bin_field_name: bin_field_name.map(str::to_string),
        bin_count: 10,
    }
}

/// The score descending
fn score_descending() -> Vec<OrderByConstraint> {
    vec![OrderByConstraint { field: "score".into(), ascending: Some(false), nulls_first: Some(false) }]
}

/// The computations of the tests with the queue of their tables
struct Computations {
    state: ComputationState,
    releases: ReleaseQueue,
}

impl Computations {
    /// Without computations
    fn new() -> Self {
        Self { state: ComputationState::default(), releases: ReleaseQueue::default() }
    }

    /// Table 1 with its result
    fn with_result() -> Self {
        let mut computations = Self::new();
        assert!(!computations.insert(1));
        computations
    }

    /// Table 1 with its result imported into a data frame
    fn imported() -> Self {
        let mut computations = Self::with_result();
        let (data_frame, numbered) = (computations.data_frame(INPUT_FRAME), computations.table(110, 4));
        computations.change(|computation| {
            computation.set_imported_table(data_frame, numbered, "rowNumber".into());
            true
        });
        assert_eq!(computations.released(), (vec![INPUT_TABLE], vec![]));
        computations
    }

    /// Start the computation of the result for a table, returns whether it replaced one
    fn insert(&mut self, table_id: TableId) -> bool {
        self.state.insert(TableComputation::new(
            table_id,
            self.releases.hold_table(INPUT_TABLE, 4, Arc::new(Schema::empty())),
            vec!["rowNumber".into(), "score".into()],
            input_columns(),
            Some("connection".into()),
            None,
        ))
    }

    fn table(&self, id: Handle, rows: u64) -> ArrowTable {
        self.releases.hold_table(id, rows, Arc::new(Schema::empty()))
    }

    fn data_frame(&self, id: DataFrameId) -> DataFrame {
        self.releases.hold_data_frame(id)
    }

    /// The tables and the data frames that lost their last holder since the last call, ascending
    fn released(&self) -> (Vec<Handle>, Vec<DataFrameId>) {
        let (mut tables, mut data_frames) = (self.releases.take_tables(), self.releases.take_data_frames());
        tables.sort();
        data_frames.sort();
        (tables, data_frames)
    }

    /// The computation of table 1
    fn computation(&self) -> &TableComputation {
        self.state.computation(1).expect("a computation")
    }

    fn version(&self) -> ComputationVersion {
        self.computation().version
    }

    /// Change the computation of table 1
    fn change(&mut self, change: impl FnOnce(&mut TableComputation) -> bool) -> bool {
        self.state.change(1, change)
    }

    /// The score summary: a table and a data frame of the same number
    fn score_summary(&self, id: DataFrameId) -> ColumnAggregate {
        let (table, data_frame) = (self.table(1000 + id as Handle, 4), self.data_frame(id));
        ColumnAggregate::Ordinal(ColumnSummary { table, data_frame, analysis: None })
    }

    fn filtered_score_summary(&self, id: DataFrameId, filter_version: ComputationVersion) -> FilteredColumnAggregate {
        FilteredColumnAggregate { aggregate: self.score_summary(id), filter_version, data_search_request_id: None }
    }

    fn table_aggregation(&self, id: DataFrameId) -> TableAggregation {
        let (table, data_frame) = (self.table(1000 + id as Handle, 1), self.data_frame(id));
        TableAggregation { table, data_frame, count_star_field_name: "_count_star".into() }
    }

    fn filter_table(&self, id: DataFrameId, version: ComputationVersion) -> FilterTable {
        let (table, data_frame) = (self.table(1000 + id as Handle, 2), self.data_frame(id));
        FilterTable { input_row_number_column_name: "rowNumber".into(), table, data_frame, version }
    }

    fn ordering_table(&self, id: DataFrameId, version: ComputationVersion) -> OrderingTable {
        OrderingTable {
            input_row_number_column_name: "rowNumber".into(),
            ordering_constraints: score_descending(),
            table: self.table(1000 + id as Handle, 2),
            data_frame: self.data_frame(id),
            version,
            data_search_request_id: None,
        }
    }

    fn search_table(&self, id: DataFrameId, version: ComputationVersion, request_id: u64) -> DataSearchTable {
        DataSearchTable {
            input_row_number_column_name: "rowNumber".into(),
            table: self.table(1000 + id as Handle, 2),
            data_frame: self.data_frame(id),
            version,
            request_id,
        }
    }

    /// The data frame of the computation
    fn input(&self) -> DataFrame {
        self.computation().data_frame.clone().expect("a data frame")
    }

    fn start(&mut self, task: ComputationTask) -> TaskId {
        self.state.start_task(task, NOW).expect("a task")
    }

    fn start_filtering(&mut self) -> TaskId {
        self.start(ComputationTask::TableFiltering(TableFilteringTask {
            table_id: 1,
            table_version: ComputationVersion::new(0, 20),
            input_data_table: self.computation().data_table.clone(),
            input_data_frame: self.input(),
            row_number_column_name: "rowNumber".into(),
            filters: vec![RowFilter::Scalar(ScalarFilter {
                field_name: "score".into(),
                op: FilterOp::Less,
                value: 20.0,
            })],
        }))
    }

    fn start_ordering(&mut self, ordering_constraints: Vec<OrderByConstraint>) -> TaskId {
        self.start(ComputationTask::TableOrdering(TableOrderingTask {
            table_id: 1,
            table_version: ComputationVersion::new(0, 20),
            input_data_table: self.computation().data_table.clone(),
            input_data_frame: self.input(),
            filter_table: None,
            data_search_table: None,
            row_number_column_name: "rowNumber".into(),
            ordering_constraints,
        }))
    }

    fn start_data_search(&mut self, request_id: u64) -> TaskId {
        self.start(ComputationTask::DataSearch(DataSearchTask {
            table_id: 1,
            table_version: self.version(),
            input_data_frame: self.input(),
            row_number_column_name: "rowNumber".into(),
            columns: Vec::new(),
            pattern: "10".into(),
            request_id,
        }))
    }

    fn score_aggregation(&self, table_aggregate: TableAggregation) -> ColumnAggregationTask {
        ColumnAggregationTask {
            table_id: 1,
            table_version: ComputationVersion::new(0, 20),
            column_id: 1,
            column_entry: ColumnGroup::Ordinal(score()),
            input_data_frame: self.input(),
            table_aggregate,
        }
    }

    fn start_filtered_aggregation(&mut self, filter: FilterTable) -> TaskId {
        let mut column = self.score_aggregation(self.table_aggregation(20));
        column.table_version = filter.version;
        self.start(ComputationTask::FilteredColumnAggregation(FilteredColumnAggregationTask {
            column,
            selection_row_count: filter.table.rows(),
            filter_table: Some(filter),
            data_search_table: None,
            unfiltered_aggregate: self.score_summary(21),
        }))
    }

    /// The summary of the score in data frame 3 and a filtering that runs. Returns the version of the filter.
    fn with_score_summary() -> (Self, ComputationVersion) {
        let mut computations = Self::imported();
        let task = computations.score_aggregation(computations.table_aggregation(2));
        let aggregation = computations.start(ComputationTask::ColumnAggregation(task));
        let summary = computations.score_summary(3);
        assert!(computations.change(|computation| computation.set_column_aggregate(1, summary, NOW)));
        computations.state.end_task(aggregation);
        let filtering = computations.start_filtering();
        computations.state.end_task(filtering);
        let version = computations.version();
        (computations, version)
    }

    /// Drop the computation, everything that it held is released
    fn delete(mut self, data_frames: &[DataFrameId]) {
        self.released();
        assert!(self.state.remove(1));
        assert_eq!(self.released().1, data_frames);
    }
}

#[test]
fn a_computation_starts_with_its_result() {
    let computations = Computations::with_result();
    assert_eq!(computations.state.computations().count(), 1);
    let computation = computations.computation();
    // The computation queries are tracked on the connection that ran the query of the table
    assert_eq!(computation.connection_id.as_deref(), Some("connection"));
    assert_eq!(computation.data_table.id(), INPUT_TABLE);
    assert_eq!(computation.data_table_fields, ["rowNumber", "score"]);
    assert_eq!(computation.column_groups, input_columns());
    assert_eq!(computation.data_frame, None);
    assert_eq!(computations.released(), (vec![], vec![]));
}

#[test]
fn keeps_column_matches_visible_while_a_replacement_search_is_pending() {
    let mut computations = Computations::imported();
    let set = |pattern: &str| {
        let pattern = pattern.to_string();
        |computation: &mut TableComputation| computation.set_search_pattern(SearchKind::Columns, pattern)
    };
    let input = computations.input();
    assert!(computations.change(set("score")));
    assert!(computations.change(|computation| computation.set_column_matches(&input, 1, vec![1])));
    assert!(computations.change(set("sc")));

    let search = &computations.computation().column_search;
    assert!(search.pending);
    assert_eq!(search.requested_pattern, "sc");
    assert_eq!(search.applied_pattern, "score");
    assert_eq!(search.matching_column_groups, Some(vec![1]));

    // The same pending pattern changes nothing
    assert!(!computations.change(set("sc")));
}

#[test]
fn accepts_the_latest_materialized_data_search_without_changing_the_filter_version() {
    let mut computations = Computations::imported();
    computations.change(|computation| computation.set_search_pattern(SearchKind::Data, "10".into()));
    let (before, input) = (computations.version(), computations.input());
    let search = computations.search_table(2, before, 1);
    assert!(computations.change(|computation| computation.set_data_search(&input, search, NOW)));

    let computation = computations.computation();
    assert_eq!(computation.version, before);
    assert_eq!(computation.data_search.matching_rows, Some(2));
    assert!(!computation.data_search.pending);
    assert_eq!(computation.data_search.applied_pattern, "10");
    assert_eq!(computation.data_search_table.as_ref().map(|search| search.data_frame.id()), Some(2));
    assert_eq!(computations.released(), (vec![], vec![]));
}

#[test]
fn refuses_a_data_search_of_an_older_request_or_other_data() {
    let mut computations = Computations::imported();
    computations.change(|computation| computation.set_search_pattern(SearchKind::Data, "10".into()));
    computations.change(|computation| computation.set_search_pattern(SearchKind::Data, "42".into()));
    let (version, input) = (computations.version(), computations.input());
    let older = computations.search_table(2, version, 1);
    assert!(!computations.change(|computation| computation.set_data_search(&input, older, NOW)));
    let imported_again = computations.search_table(3, ComputationVersion::new(version.data + 1, 0), 2);
    assert!(!computations.change(|computation| computation.set_data_search(&input, imported_again, NOW)));
    let (other, search) = (computations.data_frame(5), computations.search_table(4, version, 2));
    assert!(!computations.change(|computation| computation.set_data_search(&other, search, NOW)));
    drop(other);
    assert_eq!(computations.released(), (vec![1002, 1003, 1004], vec![2, 3, 4, 5]));
    assert!(computations.computation().data_search.pending);
}

#[test]
fn drops_the_data_search_of_the_latest_request_when_it_fails() {
    let mut computations = Computations::imported();
    let set = |pattern: &str| {
        let pattern = pattern.to_string();
        |computation: &mut TableComputation| computation.set_search_pattern(SearchKind::Data, pattern)
    };
    computations.change(set("10"));
    let input = computations.input();
    let search = computations.search_table(2, computations.version(), 1);
    computations.change(|computation| computation.set_data_search(&input, search, NOW));
    computations.change(set("42"));
    let computation = computations.computation();
    assert_eq!(computation.data_search_table.as_ref().map(|search| search.data_frame.id()), Some(2));
    let latest = computation.data_search.request_id;

    // Failures of older requests and of other data frames are ignored
    let revision = computations.computation().revision();
    let other = computations.data_frame(9);
    assert!(!computations.change(|computation| computation.fail_data_search(&input, 1, "stale".into())));
    assert!(!computations.change(|computation| computation.fail_data_search(&other, latest, "other".into())));
    assert_eq!(computations.computation().revision(), revision);

    assert!(computations.change(|computation| computation.fail_data_search(&input, latest, "boom".into())));
    let computation = computations.computation();
    assert_eq!(computation.data_search.error.as_deref(), Some("boom"));
    assert!(!computation.data_search.pending);
    assert_eq!(computation.data_search.matching_rows, None);
    assert_eq!(computation.data_search.applied_pattern, "");
    assert_eq!(computation.data_search_table, None);
    assert_eq!(computations.released(), (vec![1002], vec![2]));
}

#[test]
fn records_the_error_of_a_failed_column_search() {
    let mut computations = Computations::imported();
    computations.change(|computation| computation.set_search_pattern(SearchKind::Columns, "sc".into()));
    let request_id = computations.computation().column_search.request_id;
    let input = computations.input();
    let stale = request_id + 1;
    assert!(!computations.change(|computation| computation.fail_column_search(&input, stale, "stale".into())));
    assert!(computations.change(|computation| computation.fail_column_search(&input, request_id, "bad".into())));
    let computation = computations.computation();
    assert_eq!(computation.column_search.error.as_deref(), Some("bad"));
    assert!(!computation.column_search.pending);
    assert_eq!(computation.column_search.matching_column_groups, None);
    assert_eq!(computation.data_search.error, None);
}

#[test]
fn keeps_the_computation_for_equal_cross_filters() {
    let mut computations = Computations::imported();
    assert!(!computations.change(|computation| computation.set_cross_filters(CrossFilters::new())));
    assert!(!computations.state.change(7, |computation| computation.set_cross_filters(CrossFilters::new())));

    let mut filters = CrossFilters::new();
    filters.set_most_frequent_values(1, &category(), &[3]);
    assert!(computations.change(|computation| computation.set_cross_filters(filters.clone())));
    assert_eq!(computations.computation().cross_filters, filters);
}

#[test]
fn tracks_the_latest_data_search_task_and_ignores_the_failure_of_an_older_one() {
    let mut computations = Computations::imported();
    let first = computations.start_data_search(1);
    let second = computations.start_data_search(2);
    assert!(!computations.state.fail_task(first, TaskStatus::Cancelled, "cancelled".into(), NOW + 1));
    let status = |computations: &Computations| {
        let task = computations.computation().tasks.data_search.as_ref().unwrap();
        (task.task_id, task.progress.status, task.progress.failed_at)
    };
    assert_eq!(status(&computations), (second, TaskStatus::Running, None));
    assert!(computations.state.fail_task(second, TaskStatus::Failed, "boom".into(), NOW + 1));
    assert_eq!(status(&computations), (second, TaskStatus::Failed, Some(NOW + 1)));
}

#[test]
fn dropping_a_computation_releases_its_tables() {
    let mut computations = Computations::with_result();
    assert!(computations.state.remove(1));
    assert_eq!(computations.state.computations().count(), 0);
    assert_eq!(computations.released(), (vec![INPUT_TABLE], vec![]));
    assert!(!computations.state.remove(1));
}

#[test]
fn releases_the_previous_computation_when_replacing_the_same_table_id() {
    let mut computations = Computations::imported();
    let revision = computations.computation().revision();
    assert!(computations.insert(1));
    assert_eq!(computations.computation().data_frame, None);
    assert_ne!(computations.computation().revision(), revision);
    assert_eq!(computations.released(), (vec![110], vec![INPUT_FRAME]));
}

#[test]
fn a_filtering_moves_the_filter_version() {
    let mut computations = Computations::imported();
    let before = computations.version();
    let task_id = computations.start_filtering();
    // The task computes the filter for the version of the computation
    assert_eq!(computations.version(), before.with_filter_increment());
    let Some(ComputationTask::TableFiltering(task)) = computations.state.running_task(task_id) else {
        panic!("a filtering")
    };
    assert_eq!(task.table_version, before.with_filter_increment());
    let tracked = computations.computation().tasks.filtering.as_ref().unwrap();
    assert_eq!((tracked.task_id, tracked.progress.status), (task_id, TaskStatus::Running));
    assert_eq!(tracked.progress.started_at, NOW);
    assert_eq!(tracked.task.table_version, before.with_filter_increment());

    computations.state.end_task(task_id);
    assert!(computations.state.running_task(task_id).is_none());
    assert!(computations.computation().tasks.filtering.is_some());
    assert_eq!(computations.released(), (vec![], vec![]));
    computations.delete(&[INPUT_FRAME]);
}

#[test]
fn a_running_task_holds_its_tables_after_its_computation_is_gone() {
    let mut computations = Computations::imported();
    let task_id = computations.start_filtering();
    assert!(computations.state.remove(1));
    assert_eq!(computations.released(), (vec![], vec![]));
    computations.state.end_task(task_id);
    assert_eq!(computations.released(), (vec![110], vec![INPUT_FRAME]));
}

#[test]
fn an_ordering_is_computed_for_the_version_of_the_computation() {
    let mut computations = Computations::imported();
    let task_id = computations.start_ordering(score_descending());
    let tracked = computations.computation().tasks.ordering.as_ref().unwrap();
    assert_eq!((tracked.task_id, tracked.progress.status), (task_id, TaskStatus::Running));
    assert_eq!(tracked.task.table_version, computations.version());
    computations.state.end_task(task_id);
    computations.delete(&[INPUT_FRAME]);
}

#[test]
fn the_statistics_replace_the_earlier_ones() {
    let mut computations = Computations::imported();
    let task = TableAggregationTask {
        table_id: 1,
        table_version: ComputationVersion::new(0, 20),
        column_entries: input_columns(),
        input_data_frame: computations.input(),
    };
    let task_id = computations.start(ComputationTask::TableAggregation(task));
    computations.state.end_task(task_id);
    for id in [2, 3] {
        let aggregation = computations.table_aggregation(id);
        computations.change(|computation| {
            computation.set_table_aggregation(aggregation, NOW);
            true
        });
    }
    assert_eq!(computations.released(), (vec![1002], vec![2]));
    let computation = computations.computation();
    assert_eq!(computation.table_aggregation.as_ref().map(|aggregation| aggregation.data_frame.id()), Some(3));
    assert_eq!(computation.tasks.table_aggregation.as_ref().unwrap().progress.status, TaskStatus::Succeeded);
    computations.delete(&[INPUT_FRAME, 3]);
}

#[test]
fn the_imported_table_replaces_the_result() {
    let mut computations = Computations::with_result();
    let before = computations.version();
    let (data_frame, numbered) = (computations.data_frame(1), computations.table(110, 4));
    computations.change(|computation| {
        computation.set_imported_table(data_frame, numbered, "rowNumber".into());
        true
    });
    // The result goes back to the host, the numbered table is the table of the computation
    assert_eq!(computations.released(), (vec![INPUT_TABLE], vec![]));
    let computation = computations.computation();
    assert_eq!(computation.version, before.with_data_increment());
    assert_eq!(computation.data_table.id(), 110);
    assert_eq!(computation.data_frame.as_ref().map(DataFrame::id), Some(1));
    // The rows can be read from the data frame of the import, the system columns don't have to be there
    assert_eq!(computation.row_number_field.as_deref(), Some("rowNumber"));
    assert_eq!(computation.row_number_column_group, None);
    // A table imported for a computation that is gone goes back to the host
    let (data_frame, numbered) = (computations.data_frame(3), computations.table(111, 4));
    assert!(!computations.state.change(2, |computation| {
        computation.set_imported_table(data_frame, numbered, "rowNumber".into());
        true
    }));
    assert_eq!(computations.released(), (vec![111], vec![3]));
}

#[test]
fn system_columns_replace_the_data_frame() {
    let mut computations = Computations::imported();
    let before = computations.version();
    let task = SystemColumnsTask {
        table_id: 1,
        table_version: ComputationVersion::default(),
        column_entries: input_columns(),
        input_table: computations.computation().data_table.clone(),
        input_data_frame: computations.input(),
        row_number_field_name: "_rownum".into(),
        table_aggregate: computations.table_aggregation(4),
    };
    computations.start(ComputationTask::SystemColumns(task));
    let mut columns = input_columns();
    columns.push(ColumnGroup::RowNumber(RowNumberColumnGroup { row_number_field_name: "_rownum".into() }));
    let data_frame = computations.data_frame(2);
    computations.change(|computation| {
        computation.set_system_columns(data_frame, columns.clone(), NOW);
        true
    });
    let computation = computations.computation();
    assert_eq!(computation.version, before.with_data_increment());
    // The table stays
    assert_eq!(computation.data_table.id(), 110);
    assert_eq!(computation.data_frame.as_ref().map(DataFrame::id), Some(2));
    assert_eq!(computation.column_groups, columns);
    // The last row number column counts
    assert_eq!(computation.row_number_column_group, Some(2));
    assert_eq!(computation.tasks.system_columns.as_ref().unwrap().progress.status, TaskStatus::Succeeded);
}

#[test]
fn a_task_of_an_unknown_column_or_computation_does_not_start() {
    let mut computations = Computations::imported();
    let revision = computations.computation().revision();
    let mut task = computations.score_aggregation(computations.table_aggregation(2));
    task.column_id = 2;
    assert_eq!(computations.state.start_task(ComputationTask::ColumnAggregation(task), NOW), None);
    let mut task = computations.score_aggregation(computations.table_aggregation(3));
    task.table_id = 7;
    assert_eq!(computations.state.start_task(ComputationTask::ColumnAggregation(task), NOW), None);
    assert_eq!(computations.computation().revision(), revision);
    // The statistics that the tasks held go back to the host
    assert_eq!(computations.released(), (vec![1002, 1003], vec![2, 3]));
}

#[test]
fn stores_column_summaries_and_releases_the_previous_one() {
    let mut computations = Computations::imported();
    let task = computations.score_aggregation(computations.table_aggregation(2));
    computations.start(ComputationTask::ColumnAggregation(task));

    let first = computations.score_summary(10);
    assert!(computations.change(|computation| computation.set_column_aggregate(1, first, NOW)));
    let summary = |computations: &Computations| {
        let aggregate = computations.computation().column_aggregate(1).and_then(ColumnAggregate::summary);
        aggregate.map(|summary| summary.data_frame.id())
    };
    assert_eq!(summary(&computations), Some(10));
    let task = computations.computation().tasks.column_aggregation[1].as_ref().unwrap();
    assert_eq!(task.progress.status, TaskStatus::Succeeded);
    assert_eq!(computations.released(), (vec![], vec![]));

    let second = computations.score_summary(11);
    assert!(computations.change(|computation| computation.set_column_aggregate(1, second, NOW)));
    assert_eq!(summary(&computations), Some(11));
    assert_eq!(computations.released(), (vec![1010], vec![10]));

    // Summaries of unknown tables and of columns without a task are released right away
    let revision = computations.computation().revision();
    for (table_id, column_id) in [(7, 1), (1, 0), (1, 9)] {
        let refused = computations.score_summary(12);
        assert!(!computations
            .state
            .change(table_id, |computation| computation.set_column_aggregate(column_id, refused, NOW)));
        assert_eq!(computations.released(), (vec![1012], vec![12]));
    }
    assert_eq!(computations.computation().revision(), revision);
}

#[test]
fn marks_filtered_column_summaries_outdated_when_a_filter_arrives() {
    let (mut computations, version) = Computations::with_score_summary();
    let filter = computations.filter_table(4, version);
    assert!(computations.change(|computation| computation.set_filter(version, Some(filter), NOW)));
    let computation = computations.computation();
    assert_eq!(computation.filter_table.as_ref().map(|filter| filter.version), Some(version));
    // The version moved when the filtering was scheduled
    assert_eq!(computation.version, version);
    assert!(!computation.filtered_column_aggregate_outdated(0));
    assert!(computation.filtered_column_aggregate_outdated(1));
    assert!(computation.tasks.filtered_column_aggregation[1].is_none());
    assert_eq!(computation.tasks.filtering.as_ref().unwrap().progress.status, TaskStatus::Succeeded);

    // Clearing the filter drops the outdated marks
    assert!(computations.change(|computation| computation.set_filter(version, None, NOW)));
    assert_eq!(computations.released(), (vec![1004], vec![4]));
    assert!(!computations.computation().filtered_column_aggregate_outdated(1));
}

#[test]
fn refuses_a_filter_of_an_older_version() {
    let (mut computations, version) = Computations::with_score_summary();
    let stale = ComputationVersion::new(version.data, version.filter - 1);
    let filter = computations.filter_table(4, stale);
    assert!(!computations.change(|computation| computation.set_filter(stale, Some(filter), NOW)));
    assert_eq!(computations.released(), (vec![1004], vec![4]));
    let computation = computations.computation();
    assert_eq!(computation.version, version);
    assert_eq!(computation.filter_table, None);
}

#[test]
fn a_filter_drops_the_ordering_of_the_rows_before() {
    let mut computations = Computations::imported();
    computations.start_ordering(score_descending());
    let ordering = computations.ordering_table(5, computations.version());
    assert!(computations.change(|computation| computation.set_ordering(ordering, NOW)));

    computations.start_filtering();
    let version = computations.version();
    let filter = computations.filter_table(4, version);
    assert!(computations.change(|computation| computation.set_filter(version, Some(filter), NOW)));
    assert_eq!(computations.released(), (vec![1005], vec![5]));
    let computation = computations.computation();
    assert_eq!(computation.filter_table.as_ref().map(|filter| filter.version), Some(version));
    assert_eq!(computation.ordering_table, None);
}

#[test]
fn stores_the_ordering_without_replacing_the_table() {
    let mut computations = Computations::imported();
    computations.start_ordering(score_descending());
    let version = computations.version();
    let ordering = computations.ordering_table(5, version);
    assert!(computations.change(|computation| computation.set_ordering(ordering, NOW)));
    assert_eq!(computations.released(), (vec![], vec![]));
    let computation = computations.computation();
    // An ordering doesn't change the version
    assert_eq!(computation.version, version);
    assert_eq!(computation.data_frame.as_ref().map(DataFrame::id), Some(INPUT_FRAME));
    assert_eq!(computation.data_table.id(), 110);
    assert_eq!(computation.ordering_table.as_ref().map(|ordering| ordering.data_frame.id()), Some(5));
    assert_eq!(computation.data_table_ordering, score_descending());
    assert_eq!(computation.tasks.ordering.as_ref().unwrap().progress.status, TaskStatus::Succeeded);

    computations.change(|computation| {
        computation.clear_ordering();
        true
    });
    assert_eq!(computations.released(), (vec![1005], vec![5]));
    let computation = computations.computation();
    assert_eq!(computation.data_table_ordering, Vec::new());
    assert_eq!(computation.ordering_table, None);
    assert_eq!(computation.tasks.ordering.as_ref().unwrap().task.ordering_constraints, Vec::new());
}

#[test]
fn refuses_an_ordering_that_was_cleared_or_that_is_of_another_version() {
    let mut computations = Computations::imported();
    computations.start_ordering(score_descending());
    let version = computations.version();
    let other = ComputationVersion::new(version.data, version.filter + 1);
    let ordering = computations.ordering_table(5, other);
    assert!(!computations.change(|computation| computation.set_ordering(ordering, NOW)));
    assert_eq!(computations.released(), (vec![1005], vec![5]));

    computations.change(|computation| {
        computation.clear_ordering();
        true
    });
    let ordering = computations.ordering_table(6, version);
    assert!(!computations.change(|computation| computation.set_ordering(ordering, NOW)));
    assert_eq!(computations.released(), (vec![1006], vec![6]));
    let computation = computations.computation();
    assert_eq!(computation.version, version);
    assert_eq!(computation.data_table_ordering, Vec::new());
    assert_eq!(computation.ordering_table, None);
}

#[test]
fn refuses_filtered_summaries_of_an_older_filter_and_keeps_the_active_task() {
    let (mut computations, version) = Computations::with_score_summary();
    let filter = computations.filter_table(4, version);
    assert!(computations.change(|computation| computation.set_filter(version, Some(filter.clone()), NOW)));
    computations.start_filtered_aggregation(filter);

    let stale = ComputationVersion::new(version.data, version.filter - 1);
    let summary = computations.filtered_score_summary(6, stale);
    assert!(!computations.change(|computation| computation.set_filtered_column_aggregate(1, summary, NOW)));
    assert_eq!(computations.released(), (vec![1006], vec![6]));
    let status = |computations: &Computations| {
        let computation = computations.computation();
        (
            computation.filtered_column_aggregate(1).map(|aggregate| aggregate.filter_version),
            computation.filtered_column_aggregate_outdated(1),
            computation.tasks.filtered_column_aggregation[1].as_ref().unwrap().progress.status,
        )
    };
    assert_eq!(status(&computations), (None, true, TaskStatus::Running));

    let summary = computations.filtered_score_summary(6, version);
    assert!(computations.change(|computation| computation.set_filtered_column_aggregate(1, summary, NOW)));
    assert_eq!(status(&computations), (Some(version), false, TaskStatus::Succeeded));
    assert_eq!(computations.released(), (vec![], vec![]));
}

#[test]
fn ending_the_data_search_drops_its_rows() {
    let mut computations = Computations::imported();
    computations.change(|computation| computation.set_search_pattern(SearchKind::Data, "10".into()));
    let (version, input) = (computations.version(), computations.input());
    let task = computations.start_data_search(1);
    let search = computations.search_table(2, version, 1);
    assert!(computations.change(|computation| computation.set_data_search(&input, search, NOW)));
    computations.state.end_task(task);

    assert!(computations.change(|computation| computation.set_search_pattern(SearchKind::Data, String::new())));
    assert_eq!(computations.released(), (vec![1002], vec![2]));
    let computation = computations.computation();
    assert_eq!(computation.data_search_table, None);
    assert!(computation.tasks.data_search.is_none());
    // The cleared pattern is applied right away
    assert_eq!(computation.data_search.applied_request_id, computation.data_search.request_id);
    assert!(!computation.data_search.pending);
    assert_eq!(computation.data_search.requested_pattern, "");
}

#[test]
fn revisions_change_with_every_change() {
    let mut computations = Computations::imported();
    let revision = computations.computation().revision();
    assert!(computations.change(|computation| computation.set_search_pattern(SearchKind::Columns, "a".into())));
    let changed = computations.computation().revision();
    assert!(changed > revision);
    // The end of a task doesn't change the computation
    let task_id = computations.start_ordering(Vec::new());
    let revision = computations.computation().revision();
    assert!(revision > changed);
    computations.state.end_task(task_id);
    assert_eq!(computations.computation().revision(), revision);
}

// ------------------------------------------------------------
// Cross filters

#[test]
fn cross_filters_equal() {
    let ordinal = binned("x", Some("_bin"));
    assert!(CrossFilters::new().selects_same(&CrossFilters::new()));

    // Key counts differ
    let mut a = CrossFilters::new();
    let b = CrossFilters::new();
    a.add_histogram_filter(1, &ordinal, Some((0.0, 1.0)));
    assert!(!a.selects_same(&b));
    assert!(!b.selects_same(&a));

    // Filter types differ for the same column
    let mut b = CrossFilters::new();
    b.column_filters.insert(1, CrossFilterPredicate::MostFrequent { value_ids: vec![1], filters: Vec::new() });
    assert!(!a.selects_same(&b));

    // Histogram selections
    let mut a = CrossFilters::new();
    let mut b = CrossFilters::new();
    a.add_histogram_filter(1, &ordinal, Some((0.0, 5.0)));
    b.add_histogram_filter(1, &ordinal, Some((2.0, 5.0)));
    assert!(!a.selects_same(&b));
    a.add_histogram_filter(1, &ordinal, Some((2.0, 5.0)));
    assert!(a.selects_same(&b));

    // Most frequent values compare by their value ids, not by the order of the selection
    let mut a = CrossFilters::new();
    let mut b = CrossFilters::new();
    a.set_most_frequent_values(1, &category(), &[2]);
    b.set_most_frequent_values(1, &category(), &[2]);
    assert!(a.selects_same(&b));
    b.set_most_frequent_values(1, &category(), &[3]);
    assert!(!a.selects_same(&b));
    a.set_most_frequent_values(1, &category(), &[5, 2]);
    b.set_most_frequent_values(1, &category(), &[2, 5, 2]);
    assert!(a.selects_same(&b));
    b.set_most_frequent_values(1, &category(), &[2]);
    assert!(!a.selects_same(&b));
}

#[test]
fn cross_filter_transforms() {
    assert_eq!(CrossFilters::new().filter_transforms(), Vec::new());

    // A histogram without bins filters nothing
    let mut filters = CrossFilters::new();
    filters.add_histogram_filter(1, &binned("score", None), Some((1.0, 3.0)));
    assert_eq!(filters.filter_transforms(), Vec::new());

    // A histogram with bins filters the range of bins, most frequent values their ids, in the order of the columns
    let mut filters = CrossFilters::new();
    filters.set_most_frequent_values(2, &category(), &[7, 3]);
    filters.add_histogram_filter(1, &binned("score", Some("_score_bin")), Some((2.0, 7.0)));
    let filter = |field_name: &str, op: FilterOp, value: f64| {
        RowFilter::Scalar(ScalarFilter { field_name: field_name.into(), op, value })
    };
    assert_eq!(
        filters.filter_transforms(),
        vec![
            filter("_score_bin", FilterOp::GreaterEqual, 2.0),
            filter("_score_bin", FilterOp::LessEqual, 7.0),
            RowFilter::In { field_name: "_category_id".into(), values: vec![3, 7] },
        ]
    );

    let mut filters = CrossFilters::new();
    filters.add_histogram_filter(1, &binned("a", Some("_a_bin")), Some((0.0, 4.0)));
    filters.add_histogram_filter(2, &binned("b", Some("_b_bin")), Some((1.0, 9.0)));
    assert_eq!(filters.filter_transforms().len(), 4);
}

#[test]
fn cross_filters_contain_histogram_filters() {
    let ordinal = binned("x", Some("_bin"));
    let mut filters = CrossFilters::new();
    assert!(filters.contains_histogram_filter(1, None));
    assert!(!filters.contains_histogram_filter(1, Some((0.0, 5.0))));
    filters.add_histogram_filter(1, &ordinal, Some((2.0, 8.0)));
    assert!(!filters.contains_histogram_filter(1, None));
    assert!(filters.contains_histogram_filter(1, Some((2.0, 8.0))));
    assert!(!filters.contains_histogram_filter(1, Some((3.0, 8.0))));
    assert!(!filters.contains_histogram_filter(1, Some((2.0, 9.0))));

    let mut filters = CrossFilters::new();
    filters.column_filters.insert(1, CrossFilterPredicate::MostFrequent { value_ids: vec![1], filters: Vec::new() });
    assert!(!filters.contains_histogram_filter(1, Some((0.0, 5.0))));
}

#[test]
fn cross_filters_add_histogram_filters() {
    let mut filters = CrossFilters::new();
    filters.add_histogram_filter(1, &binned("x", None), None);
    assert!(filters.column_filters.is_empty());

    // Without bins the selection has no filters
    filters.add_histogram_filter(1, &binned("score", None), Some((1.0, 4.0)));
    assert_eq!(
        filters.column_filters.get(&1),
        Some(&CrossFilterPredicate::Histogram { selection: (1.0, 4.0), filters: Vec::new() })
    );

    // A selection overwrites the one of the column, none removes it
    let ordinal = binned("score", Some("_score_bin"));
    filters.add_histogram_filter(1, &ordinal, Some((3.0, 9.0)));
    let Some(CrossFilterPredicate::Histogram { selection, filters: scalar_filters }) = filters.column_filters.get(&1)
    else {
        panic!("expected a histogram filter");
    };
    assert_eq!(*selection, (3.0, 9.0));
    assert_eq!(scalar_filters.len(), 2);
    let scalar = |filter: &RowFilter| match filter {
        RowFilter::Scalar(filter) => (filter.op, filter.value),
        RowFilter::In { .. } => panic!("expected a comparison"),
    };
    assert_eq!(scalar(&scalar_filters[0]), (FilterOp::GreaterEqual, 3.0));
    assert_eq!(scalar(&scalar_filters[1]), (FilterOp::LessEqual, 9.0));
    filters.add_histogram_filter(1, &ordinal, None);
    assert!(filters.column_filters.is_empty());
}

#[test]
fn cross_filters_most_frequent_values() {
    let mut filters = CrossFilters::new();
    assert_eq!(filters.most_frequent_values(1), &[] as &[i64]);
    let select = |filters: &mut CrossFilters, value_id: Option<i64>| {
        filters.select_most_frequent_value(1, &category(), value_id);
        filters.most_frequent_values(1).to_vec()
    };

    // A click selects a value, one value filters with =
    assert_eq!(select(&mut filters, Some(3)), vec![3]);
    assert_eq!(
        filters.column_filters.get(&1),
        Some(&CrossFilterPredicate::MostFrequent {
            value_ids: vec![3],
            filters: vec![RowFilter::In { field_name: "_category_id".into(), values: vec![3] }],
        })
    );
    // A click on the value selected alone clears the selection
    assert_eq!(select(&mut filters, Some(3)), Vec::<i64>::new());
    assert!(filters.column_filters.is_empty());

    // Clicks add values and keep them ascending, several values filter with IN
    assert_eq!(select(&mut filters, Some(5)), vec![5]);
    assert_eq!(select(&mut filters, Some(1)), vec![1, 5]);
    assert_eq!(select(&mut filters, Some(3)), vec![1, 3, 5]);
    assert_eq!(
        filters.filter_transforms(),
        vec![RowFilter::In { field_name: "_category_id".into(), values: vec![1, 3, 5] }]
    );
    // A click on a selected value removes it, on the last one clears the selection
    assert_eq!(select(&mut filters, Some(3)), vec![1, 5]);
    assert_eq!(select(&mut filters, Some(1)), vec![5]);
    assert_eq!(select(&mut filters, Some(5)), Vec::<i64>::new());
    assert!(filters.column_filters.is_empty());

    // None clears the selection
    assert_eq!(select(&mut filters, Some(4)), vec![4]);
    assert_eq!(select(&mut filters, Some(6)), vec![4, 6]);
    assert_eq!(select(&mut filters, None), Vec::<i64>::new());
    assert!(filters.column_filters.is_empty());

    // The selection of a column leaves the other columns
    filters.set_most_frequent_values(2, &category(), &[9]);
    assert_eq!(select(&mut filters, Some(1)), vec![1]);
    assert_eq!(filters.most_frequent_values(2), &[9]);

    // A column without value ids can't select a value
    let mut filters = CrossFilters::new();
    let without_ids = StringColumnGroup { value_id_field_name: None, ..category() };
    filters.select_most_frequent_value(1, &without_ids, Some(2));
    filters.set_most_frequent_values(1, &without_ids, &[2, 3]);
    assert!(filters.column_filters.is_empty());
}
