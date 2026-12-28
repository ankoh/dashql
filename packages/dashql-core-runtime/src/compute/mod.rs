//! The computations of result tables.
//!
//! A computation summarizes a result table: the statistics of the table, a summary per column, the system columns
//! that the filters use, the cross filters with the summaries over the selected rows, an ordering and the searches of
//! the columns and the data. The tasks of `service` compute them on a compute host and hand their results to the
//! methods of the computation (`set_filter`, `set_ordering`, ...). A method takes a result that is still current and
//! returns whether it did: a result of an older filter, ordering or search changes nothing.
//!
//! The Arrow tables are tables of the host and the data frames tables in its compute database. A computation holds the
//! ones that it names, the last holder that goes queues a table for its release (`release_queue`).

pub mod cross_filters;
pub mod host;
pub mod release_queue;
pub mod service;
pub mod tasks;
pub mod types;

use std::collections::BTreeMap;

use cross_filters::CrossFilters;
use release_queue::DataFrame;
use types::{
    same_ordering, ArrowTable, ColumnAggregate, ColumnAggregationTask, ColumnGroup, ComputationTask,
    ComputationVersion, DataSearchTable, DataSearchTask, FilterTable, FilteredColumnAggregate,
    FilteredColumnAggregationTask, OrderByConstraint, OrderingTable, ResultSearchState, SystemColumnsTask,
    TableAggregation, TableAggregationTask, TableFilteringTask, TableId, TableOrderingTask, TaskId, TaskProgress,
    TaskStatus, Timestamp, TrackedTask,
};

/// The search of a result: of its columns or of its data
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SearchKind {
    /// The names of the columns
    Columns,
    /// The values of the rows
    Data,
}

/// The latest task of each kind of a computation
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ComputationTasks {
    /// The statistics of the table
    pub table_aggregation: Option<TrackedTask<TableAggregationTask>>,
    /// The system columns
    pub system_columns: Option<TrackedTask<SystemColumnsTask>>,
    /// The filtering
    pub filtering: Option<TrackedTask<TableFilteringTask>>,
    /// The ordering
    pub ordering: Option<TrackedTask<TableOrderingTask>>,
    /// The data search
    pub data_search: Option<TrackedTask<DataSearchTask>>,
    /// The summaries of the columns, by column group
    pub column_aggregation: Vec<Option<TrackedTask<ColumnAggregationTask>>>,
    /// The summaries of the columns over the selected rows, by column group
    pub filtered_column_aggregation: Vec<Option<TrackedTask<FilteredColumnAggregationTask>>>,
}

/// The computation of a result table
#[derive(Clone, Debug, PartialEq)]
pub struct TableComputation {
    /// The result table
    pub table_id: TableId,
    /// The connection that ran the query of the table, its query history lists the queries of the computation. None
    /// for a host without connections.
    pub connection_id: Option<String>,
    /// The client context of the queries of a computation without a connection, opaque JSON
    pub client_context: Option<String>,
    /// The latest tasks
    pub tasks: ComputationTasks,
    /// The version of the data and the filter
    pub version: ComputationVersion,
    /// The table: the result, with its row numbers once it is imported
    pub data_table: ArrowTable,
    /// The fields of the table that the computation was created with, in order
    pub data_table_fields: Vec<String>,
    /// The data frame of the table, with the system columns once they are computed
    pub data_frame: Option<DataFrame>,
    /// The column groups of the grid
    pub column_groups: Vec<ColumnGroup>,
    /// The ordering of the grid
    pub data_table_ordering: Vec<OrderByConstraint>,
    /// The cross filters that every view of the table shares
    pub cross_filters: CrossFilters,
    /// The rows that pass the cross filters, if a filter is active
    pub filter_table: Option<FilterTable>,
    /// The ordered rows, if an ordering is active
    pub ordering_table: Option<OrderingTable>,
    /// The search of the columns that every view of the table shares
    pub column_search: ResultSearchState,
    /// The search of the data that every view of the table shares
    pub data_search: ResultSearchState,
    /// The rows that the applied data search matched
    pub data_search_table: Option<DataSearchTable>,
    /// The column group of the row numbers, once the system columns are computed: the filters, the ordering and the
    /// searches wait for it
    pub row_number_column_group: Option<usize>,
    /// The field of the row numbers that the import appended, every data frame of the computation has it. The reads of
    /// rows need only it and the data frame, they don't wait for the system columns.
    pub row_number_field: Option<String>,
    /// The statistics of the table
    pub table_aggregation: Option<TableAggregation>,
    /// The summaries of the columns, by column group
    pub column_aggregates: Vec<Option<ColumnAggregate>>,
    /// The summaries of the columns over the selected rows, by column group. A summary stays until a new one is
    /// computed, its filter version tells whether it is current.
    pub filtered_column_aggregates: Vec<Option<FilteredColumnAggregate>>,
    /// Which summaries over the selected rows are outdated for the current selection, by column group
    pub filtered_column_aggregates_outdated: Vec<bool>,
    /// The revision of the computation, it changes with every change
    revision: u64,
}

impl TableComputation {
    /// A computation of a table that has no data frame yet
    pub fn new(
        table_id: TableId,
        data_table: ArrowTable,
        data_table_fields: Vec<String>,
        column_groups: Vec<ColumnGroup>,
        connection_id: Option<String>,
        client_context: Option<String>,
    ) -> Self {
        let columns = column_groups.len();
        Self {
            table_id,
            connection_id,
            client_context,
            tasks: ComputationTasks {
                column_aggregation: vec![None; columns],
                filtered_column_aggregation: vec![None; columns],
                ..Default::default()
            },
            version: ComputationVersion::default(),
            data_table,
            data_table_fields,
            data_frame: None,
            column_groups,
            data_table_ordering: Vec::new(),
            cross_filters: CrossFilters::new(),
            filter_table: None,
            ordering_table: None,
            column_search: ResultSearchState::default(),
            data_search: ResultSearchState::default(),
            data_search_table: None,
            row_number_column_group: None,
            row_number_field: None,
            table_aggregation: None,
            column_aggregates: vec![None; columns],
            filtered_column_aggregates: vec![None; columns],
            filtered_column_aggregates_outdated: vec![false; columns],
            revision: 0,
        }
    }

    /// The revision of the computation, it changes with every change
    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// The summary of a column group
    pub fn column_aggregate(&self, column: usize) -> Option<&ColumnAggregate> {
        self.column_aggregates.get(column).and_then(Option::as_ref)
    }

    /// The summary of a column group over the selected rows
    pub fn filtered_column_aggregate(&self, column: usize) -> Option<&FilteredColumnAggregate> {
        self.filtered_column_aggregates.get(column).and_then(Option::as_ref)
    }

    /// Is the summary of a column group over the selected rows outdated?
    pub fn filtered_column_aggregate_outdated(&self, column: usize) -> bool {
        self.filtered_column_aggregates_outdated.get(column).copied().unwrap_or(false)
    }

    /// The version of the selection: the one of the filter, else the one of the computation
    fn selection_version(&self) -> ComputationVersion {
        self.filter_table.as_ref().map_or(self.version, |filter| filter.version)
    }

    /// The applied data search
    fn data_search_request(&self) -> Option<u64> {
        self.data_search_table.as_ref().map(|search| search.request_id)
    }

    /// Which summaries over the selected rows are outdated for a filter and a data search. Without either nothing
    /// is outdated. A column with a summary over all rows is outdated unless its summary over the selected rows was
    /// computed for the version of the filter (or of the computation) and the data search.
    fn outdated_filtered_aggregates(&self, filter: Option<ComputationVersion>, search: Option<u64>) -> Vec<bool> {
        let mut outdated = self.filtered_column_aggregates_outdated.clone();
        if filter.is_none() && search.is_none() {
            outdated.fill(false);
            return outdated;
        }
        if outdated.len() < self.column_groups.len() {
            outdated.resize(self.column_groups.len(), false);
        }
        let target = filter.unwrap_or(self.version);
        for ((column, group), slot) in self.column_groups.iter().enumerate().zip(outdated.iter_mut()) {
            *slot = group.has_filtered_summary()
                && self.column_aggregate(column).is_some()
                && !self.filtered_column_aggregate(column).is_some_and(|aggregate| {
                    aggregate.filter_version.filter_matches(target) && aggregate.data_search_request_id == search
                });
        }
        outdated
    }

    /// The rows that the filters and the data search select changed: the summaries over the selected rows are outdated.
    /// They stay until new ones are computed, without a selection they go.
    fn select(&mut self, filter: Option<FilterTable>, search: Option<DataSearchTable>) {
        self.filtered_column_aggregates_outdated = self.outdated_filtered_aggregates(
            filter.as_ref().map(|filter| filter.version),
            search.as_ref().map(|search| search.request_id),
        );
        if filter.is_none() && search.is_none() {
            self.filtered_column_aggregates.fill(None);
        }
        self.filter_table = filter;
        self.data_search_table = search;
        // The ordering ordered the rows that were selected before
        self.ordering_table = None;
    }

    /// The result was imported into a data frame with its row numbers in a field, the numbered table replaces the
    /// table. It moves the data version.
    pub fn set_imported_table(&mut self, data_frame: DataFrame, data_table: ArrowTable, row_number_field: String) {
        self.version = self.version.with_data_increment();
        self.data_frame = Some(data_frame);
        self.data_table = data_table;
        self.row_number_field = Some(row_number_field);
    }

    /// The statistics of the table were computed
    pub fn set_table_aggregation(&mut self, aggregation: TableAggregation, now: Timestamp) {
        self.table_aggregation = Some(aggregation);
        if let Some(tracked) = &mut self.tasks.table_aggregation {
            tracked.progress.succeed(now);
        }
    }

    /// The system columns were computed: the data frame with them and the column groups that use them. It moves the
    /// data version.
    pub fn set_system_columns(&mut self, data_frame: DataFrame, column_groups: Vec<ColumnGroup>, now: Timestamp) {
        self.version = self.version.with_data_increment();
        self.data_frame = Some(data_frame);
        self.row_number_column_group =
            column_groups.iter().rposition(|group| matches!(group, ColumnGroup::RowNumber(_)));
        self.column_groups = column_groups;
        if let Some(tracked) = &mut self.tasks.system_columns {
            tracked.progress.succeed(now);
        }
    }

    /// The summary of a column was computed. Dropped if the computation has no task for the column.
    pub fn set_column_aggregate(&mut self, column_id: u32, aggregate: ColumnAggregate, now: Timestamp) -> bool {
        let column = column_id as usize;
        let Some(Some(tracked)) = self.tasks.column_aggregation.get_mut(column) else {
            return false;
        };
        tracked.progress.succeed(now);
        set_slot(&mut self.column_aggregates, column, Some(aggregate));
        true
    }

    /// The summary of a column over the selected rows was computed. Dropped unless it is for the task, the selection
    /// and the data search that the computation has now.
    pub fn set_filtered_column_aggregate(
        &mut self,
        column_id: u32,
        aggregate: FilteredColumnAggregate,
        now: Timestamp,
    ) -> bool {
        let column = column_id as usize;
        let version = aggregate.filter_version;
        let search = self.data_search_request();
        let selection = self.selection_version();
        let Some(Some(tracked)) = self.tasks.filtered_column_aggregation.get_mut(column) else {
            return false;
        };
        if !tracked.task.column.table_version.filter_matches(version)
            || !selection.filter_matches(version)
            || aggregate.data_search_request_id != search
            || tracked.task.data_search_table.as_ref().map(|search| search.request_id) != search
        {
            return false;
        }
        tracked.progress.succeed(now);
        set_slot(&mut self.filtered_column_aggregates, column, Some(aggregate));
        if let Some(outdated) = self.filtered_column_aggregates_outdated.get_mut(column) {
            *outdated = false;
        }
        true
    }

    /// Set the cross filters, the same selections change nothing
    pub fn set_cross_filters(&mut self, filters: CrossFilters) -> bool {
        if self.cross_filters.selects_same(&filters) {
            return false;
        }
        self.cross_filters = filters;
        true
    }

    /// A filter was computed for a version, none if no filter is active. Dropped unless the version is the current one:
    /// it moved when the filtering was scheduled, only the latest filtering is current.
    pub fn set_filter(&mut self, version: ComputationVersion, filter: Option<FilterTable>, now: Timestamp) -> bool {
        if !version.filter_matches(self.version) {
            return false;
        }
        if let Some(tracked) = &mut self.tasks.filtering {
            tracked.progress.succeed(now);
        }
        let search = self.data_search_table.take();
        self.select(filter, search);
        true
    }

    /// An ordering was computed. Dropped unless it is for the version, the data search and the ordering that the
    /// computation has now.
    pub fn set_ordering(&mut self, ordering: OrderingTable, now: Timestamp) -> bool {
        let requested = self.tasks.ordering.as_ref().map(|tracked| &tracked.task.ordering_constraints);
        if !ordering.version.filter_matches(self.version)
            || self.data_search_request() != ordering.data_search_request_id
            || !requested.is_some_and(|requested| same_ordering(requested, &ordering.ordering_constraints))
        {
            return false;
        }
        if let Some(tracked) = &mut self.tasks.ordering {
            tracked.progress.succeed(now);
        }
        self.data_table_ordering = ordering.ordering_constraints.clone();
        self.ordering_table = Some(ordering);
        true
    }

    /// Drop the ordering, an ordering that is still computed is dropped when it arrives
    pub fn clear_ordering(&mut self) {
        self.data_table_ordering.clear();
        self.ordering_table = None;
        if let Some(tracked) = &mut self.tasks.ordering {
            tracked.task.ordering_constraints.clear();
        }
    }

    /// Request a search of the columns or the data, an empty pattern ends the search. The same pattern changes
    /// nothing. The matches of the applied search stay while the new one runs, ending a data search drops its rows.
    pub fn set_search_pattern(&mut self, kind: SearchKind, pattern: String) -> bool {
        let search = match kind {
            SearchKind::Columns => &mut self.column_search,
            SearchKind::Data => &mut self.data_search,
        };
        let ended = pattern.is_empty();
        if search.requested_pattern == pattern && search.pending != ended {
            return false;
        }
        let request_id = search.request_id.saturating_add(1);
        if ended {
            *search = ResultSearchState { request_id, applied_request_id: request_id, ..Default::default() };
        } else {
            search.requested_pattern = pattern;
            search.request_id = request_id;
            search.pending = true;
            search.error = None;
        }
        if ended && kind == SearchKind::Data {
            let filter = self.filter_table.take();
            self.select(filter, None);
            self.tasks.data_search = None;
        }
        true
    }

    /// A search of the columns of a data frame matched column groups. Dropped unless the data frame and the request are
    /// current.
    pub fn set_column_matches(&mut self, data_frame: &DataFrame, request_id: u64, column_groups: Vec<u32>) -> bool {
        if self.data_frame.as_ref() != Some(data_frame) || self.column_search.request_id != request_id {
            return false;
        }
        self.column_search.apply();
        self.column_search.matching_column_groups = Some(column_groups);
        true
    }

    /// A search of the columns of a data frame failed. Dropped unless the data frame and the request are current.
    pub fn fail_column_search(&mut self, data_frame: &DataFrame, request_id: u64, error: String) -> bool {
        if self.data_frame.as_ref() != Some(data_frame) || self.column_search.request_id != request_id {
            return false;
        }
        self.column_search.fail(error);
        true
    }

    /// A search of the data of a data frame matched rows, whose matching columns the host reads from the table. Dropped
    /// unless the data frame, the request and the data version are current.
    pub fn set_data_search(&mut self, data_frame: &DataFrame, search: DataSearchTable, now: Timestamp) -> bool {
        if self.data_frame.as_ref() != Some(data_frame)
            || self.data_search.request_id != search.request_id
            || !search.version.data_matches(self.version)
        {
            return false;
        }
        self.data_search.apply();
        self.data_search.matching_rows = Some(search.table.rows());
        if let Some(tracked) = &mut self.tasks.data_search {
            tracked.progress.succeed(now);
        }
        let filter = self.filter_table.take();
        self.select(filter, Some(search));
        true
    }

    /// A search of the data of a data frame failed, it drops the rows of the data search. Dropped unless the data frame
    /// and the request are current.
    pub fn fail_data_search(&mut self, data_frame: &DataFrame, request_id: u64, error: String) -> bool {
        if self.data_frame.as_ref() != Some(data_frame) || self.data_search.request_id != request_id {
            return false;
        }
        self.data_search.fail(error);
        let filter = self.filter_table.take();
        self.select(filter, None);
        true
    }

    /// Track a task that starts running, it is the latest of its kind. A new filtering moves the filter version. False
    /// for a column group that the computation doesn't have.
    fn start_task(&mut self, task_id: TaskId, task: &mut ComputationTask, now: Timestamp) -> bool {
        fn track<T: Clone>(task_id: TaskId, task: &T, now: Timestamp) -> Option<TrackedTask<T>> {
            Some(TrackedTask { task_id, task: task.clone(), progress: TaskProgress::running(now) })
        }
        match task {
            ComputationTask::TableFiltering(task) => {
                // A new filtering gets a version of its own, a result for an older one is stale
                self.version = self.version.with_filter_increment();
                task.table_version = self.version;
                self.tasks.filtering = track(task_id, task, now);
            }
            ComputationTask::TableOrdering(task) => {
                task.table_version = self.version;
                self.tasks.ordering = track(task_id, task, now);
            }
            ComputationTask::DataSearch(task) => self.tasks.data_search = track(task_id, task, now),
            ComputationTask::TableAggregation(task) => self.tasks.table_aggregation = track(task_id, task, now),
            ComputationTask::SystemColumns(task) => self.tasks.system_columns = track(task_id, task, now),
            ComputationTask::ColumnAggregation(task) => {
                let column = task.column_id as usize;
                if column >= self.column_groups.len() {
                    return false;
                }
                set_slot(&mut self.tasks.column_aggregation, column, track(task_id, task, now));
            }
            ComputationTask::FilteredColumnAggregation(task) => {
                let column = task.column.column_id as usize;
                if column >= self.column_groups.len() {
                    return false;
                }
                set_slot(&mut self.tasks.filtered_column_aggregation, column, track(task_id, task, now));
            }
        }
        true
    }

    /// A task failed or was cancelled. False for one that isn't the latest of its kind any more.
    fn fail_task(
        &mut self,
        task_id: TaskId,
        task: &ComputationTask,
        status: TaskStatus,
        error: String,
        now: Timestamp,
    ) -> bool {
        fn progress<T>(task_id: TaskId, tracked: &mut Option<TrackedTask<T>>) -> Option<&mut TaskProgress> {
            tracked.as_mut().filter(|tracked| tracked.task_id == task_id).map(|tracked| &mut tracked.progress)
        }
        let tasks = &mut self.tasks;
        let progress = match task {
            ComputationTask::TableFiltering(_) => progress(task_id, &mut tasks.filtering),
            ComputationTask::TableOrdering(_) => progress(task_id, &mut tasks.ordering),
            ComputationTask::DataSearch(_) => progress(task_id, &mut tasks.data_search),
            ComputationTask::TableAggregation(_) => progress(task_id, &mut tasks.table_aggregation),
            ComputationTask::SystemColumns(_) => progress(task_id, &mut tasks.system_columns),
            ComputationTask::ColumnAggregation(task) => {
                tasks.column_aggregation.get_mut(task.column_id as usize).and_then(|slot| progress(task_id, slot))
            }
            ComputationTask::FilteredColumnAggregation(task) => tasks
                .filtered_column_aggregation
                .get_mut(task.column.column_id as usize)
                .and_then(|slot| progress(task_id, slot)),
        };
        match progress {
            Some(progress) => {
                progress.fail(status, error, now);
                true
            }
            None => false,
        }
    }
}

/// Set a slot of a column group, the slots grow to hold it
fn set_slot<T>(slots: &mut Vec<Option<T>>, index: usize, value: Option<T>) {
    if slots.len() <= index {
        slots.resize_with(index.saturating_add(1), || None);
    }
    if let Some(slot) = slots.get_mut(index) {
        *slot = value;
    }
}

/// The computations of the result tables and the tasks that run
#[derive(Clone, Debug, Default)]
pub struct ComputationState {
    /// The computations by table
    computations: BTreeMap<TableId, TableComputation>,
    /// The tasks that run, by task id
    running_tasks: BTreeMap<TaskId, ComputationTask>,
    /// The id of the last task
    last_task_id: TaskId,
    /// The revision of the last change of a computation
    revision: u64,
}

impl ComputationState {
    /// The computation of a table
    pub fn computation(&self, table_id: TableId) -> Option<&TableComputation> {
        self.computations.get(&table_id)
    }

    /// The computations by table
    pub fn computations(&self) -> impl Iterator<Item = (TableId, &TableComputation)> {
        self.computations.iter().map(|(id, computation)| (*id, computation))
    }

    /// Start a computation, returns whether it replaced an earlier computation of its table
    pub fn insert(&mut self, mut computation: TableComputation) -> bool {
        self.revision += 1;
        computation.revision = self.revision;
        self.computations.insert(computation.table_id, computation).is_some()
    }

    /// Drop the computation of a table, returns whether it had one
    pub fn remove(&mut self, table_id: TableId) -> bool {
        self.computations.remove(&table_id).is_some()
    }

    /// Change the computation of a table, `change` returns whether it changed. False for a table without one.
    pub fn change(&mut self, table_id: TableId, change: impl FnOnce(&mut TableComputation) -> bool) -> bool {
        let Some(computation) = self.computations.get_mut(&table_id) else {
            return false;
        };
        let changed = change(computation);
        if changed {
            self.revision += 1;
            computation.revision = self.revision;
        }
        changed
    }

    /// Start a task, its computation tracks it as the latest of its kind. None if the computation is gone or has no such
    /// column group.
    pub fn start_task(&mut self, mut task: ComputationTask, now: Timestamp) -> Option<TaskId> {
        let task_id = self.last_task_id.saturating_add(1);
        if !self.change(task.table_id(), |computation| computation.start_task(task_id, &mut task, now)) {
            return None;
        }
        self.last_task_id = task_id;
        self.running_tasks.insert(task_id, task);
        Some(task_id)
    }

    /// A task that runs
    pub fn running_task(&self, task_id: TaskId) -> Option<&ComputationTask> {
        self.running_tasks.get(&task_id)
    }

    /// A task failed or was cancelled
    pub fn fail_task(&mut self, task_id: TaskId, status: TaskStatus, error: String, now: Timestamp) -> bool {
        match self.running_tasks.get(&task_id).cloned() {
            Some(task) => {
                self.change(task.table_id(), |computation| computation.fail_task(task_id, &task, status, error, now))
            }
            None => false,
        }
    }

    /// A task ended, the computation keeps it as the latest of its kind
    pub fn end_task(&mut self, task_id: TaskId) {
        self.running_tasks.remove(&task_id);
    }
}
