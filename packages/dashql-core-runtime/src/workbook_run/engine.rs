//! The task of a run, see the module documentation.
//!
//! The run holds the workbook behind a `RefCell` and borrows it only between its awaits. It tells the host about a
//! change of the workbook after the borrow ended, so the host may read the workbook from `workbook_changed`. The run
//! waits for the statements of its plan itself (`run_statements`): a statement that ended releases the nodes that follow it.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::rc::Rc;

use dashql_buffers::execution::ExecutionGraphT;
use futures_util::future::join_all;
use futures_util::stream::{FuturesUnordered, StreamExt};

use super::plan::{
    affected_scripts, describe_plan_errors, edges, file_of, materialization_path, nodes, planned_statements,
    required_scripts, run_name, script_follows, skipped_nodes, visualization_is_valid, PlannedStatement,
};
use super::result_key::{ResultKey, ResultKeys};
use super::{
    RunFailure, RunFailureKind, RunHost, RunKind, RunOptions, RunPhase, RunResult, RunState, RunStep, ScriptEvent,
    ScriptFailure, StatementRequest, StatementTrace,
};
use crate::executor::{FailureKind, QueryFailure, QueryId, ResultRequest, StoredFile};
use crate::host::{LocalFuture, LogLevel};
use crate::perf_marks;
use crate::planner::has_manual_tag;
use crate::planner::NONE;
use crate::workbook::{RunPlanRequest, ScriptKey, ScriptVisualization, SessionHandle, Workbook, WorkbookOutcome};

/// The statements that finish between two yields to the host
const EXECUTION_YIELD_INTERVAL: usize = 8;

/// The scheduling state of a plan that runs
struct Schedule {
    /// The unfinished predecessors of the nodes
    predecessors: Vec<usize>,
    /// The nodes that are ready, in node order
    ready: Vec<usize>,
    /// The statements that run, by connection index
    running: Vec<usize>,
    /// The statements that a connection runs at once, by connection index
    max_running: Vec<usize>,
    /// The nodes that started
    launched: Vec<bool>,
    /// The nodes that don't run since they follow a statement that failed
    blocked: BTreeSet<usize>,
    /// The queries of the last outputs of the scripts
    outputs: Vec<Option<QueryId>>,
    /// The finished statements of the scripts
    finished: Vec<usize>,
    /// The finished statements of the run, for the yields to the host
    finished_total: usize,
}

impl Schedule {
    /// The schedule of a plan of a number of scripts, with the statements that its connections run at once
    fn new(plan: &RunningPlan, scripts: usize, max_running: Vec<usize>) -> Self {
        let count = nodes(&plan.plan.graph).len();
        let runs = |node: usize| !plan.skip.contains(&(node as u32));
        let mut predecessors = vec![0usize; count];
        for (_, successors) in plan.successors.iter().enumerate().filter(|(from, _)| runs(*from)) {
            for to in successors.iter().filter(|to| runs(**to)) {
                if let Some(count) = predecessors.get_mut(*to) {
                    *count += 1;
                }
            }
        }
        Self {
            ready: (0..count).filter(|node| runs(*node) && predecessors.get(*node) == Some(&0)).collect(),
            predecessors,
            running: vec![0; max_running.len()],
            max_running,
            launched: vec![false; count],
            blocked: BTreeSet::new(),
            outputs: vec![None; scripts],
            finished: vec![0; scripts],
            finished_total: 0,
        }
    }

    /// Take the first ready node of the connections that have room, in node order
    fn take_ready(&mut self, plan: &RunningPlan) -> Option<usize> {
        let position = self.ready.iter().position(|node| {
            let connection = plan.connection_of(*node);
            let running = self.running.get(connection).copied().unwrap_or(0);
            running < self.max_running.get(connection).copied().unwrap_or(1)
        })?;
        Some(self.ready.remove(position))
    }

    /// The statement of a node ended, the nodes that only waited for it are ready
    fn release(&mut self, plan: &RunningPlan, node: usize) {
        if let Some(running) = self.running.get_mut(plan.connection_of(node)) {
            *running = running.saturating_sub(1);
        }
        for successor in plan.successors.get(node).into_iter().flatten() {
            if let Some(count) = self.predecessors.get_mut(*successor) {
                *count = count.saturating_sub(1);
                if *count == 0 && !plan.skip.contains(&(*successor as u32)) && !self.blocked.contains(successor) {
                    self.ready.push(*successor);
                }
            }
        }
        self.ready.sort_unstable();
    }
}

/// A plan of the scripts and what the run reads from it
struct Plan {
    graph: ExecutionGraphT,
    /// Where every statement comes from, one per node
    statements: Vec<PlannedStatement>,
    /// The visualization of every node that produces output
    visualizations: Vec<Option<ScriptVisualization>>,
    /// The scripts with a visualization that doesn't decode
    undecodable: BTreeSet<u32>,
}

impl Plan {
    fn new(graph: ExecutionGraphT, files: &[String], target: Option<&str>) -> Self {
        let mut undecodable = BTreeSet::new();
        let visualizations = nodes(&graph)
            .iter()
            .map(|node| match (&node.visualization, node.produces_output) {
                (Some(visualization), true) if visualization_is_valid(visualization) => Some(ScriptVisualization {
                    sql: node.sql.clone().unwrap_or_default(),
                    statement_id: node.statement_id,
                    visualization: (**visualization).clone(),
                }),
                (Some(_), true) => {
                    undecodable.insert(node.script);
                    None
                }
                _ => None,
            })
            .collect();
        let statements = planned_statements(&graph, files, target);
        Self { graph, statements, visualizations, undecodable }
    }

    /// The node of the result of a script, none for a script without one, e.g. one that another script inlines
    fn result_node(&self, script: u32) -> Option<usize> {
        nodes(&self.graph).iter().position(|node| node.script == script && node.script_result)
    }

    fn has_statements(&self, script: u32) -> bool {
        nodes(&self.graph).iter().any(|node| node.script == script)
    }

    /// The connections of the plan by their ids, `node.connection` indexes them
    fn connection_ids(&self) -> Vec<String> {
        let connections = self.graph.connections.iter().flatten();
        connections.map(|connection| connection.connection_id.clone().unwrap_or_default()).collect()
    }
}

/// The plan whose statements run
struct RunningPlan {
    plan: Rc<Plan>,
    /// What the run does with the results of the scripts
    results: ScriptResults,
    /// The nodes that don't run
    skip: BTreeSet<u32>,
    /// The connection ids of the plan, `node.connection` indexes them
    connection_ids: Vec<String>,
    /// The nodes of every script
    nodes_of_script: Vec<Vec<usize>>,
    /// The node of the last output of every script
    output_nodes: Vec<Option<usize>>,
    /// The successors of every node, every pair once
    successors: Vec<Vec<usize>>,
}

impl RunningPlan {
    /// The plan of a number of scripts
    fn new(plan: Rc<Plan>, scripts: usize, results: ScriptResults, skip: BTreeSet<u32>) -> Self {
        let mut nodes_of_script: Vec<Vec<usize>> = vec![Vec::new(); scripts];
        let mut output_nodes: Vec<Option<usize>> = vec![None; scripts];
        for (index, node) in nodes(&plan.graph).iter().enumerate() {
            if let Some(list) = nodes_of_script.get_mut(node.script as usize) {
                list.push(index);
            }
            if node.produces_output {
                if let Some(output) = output_nodes.get_mut(node.script as usize) {
                    *output = Some(index);
                }
            }
        }
        let mut successors: Vec<Vec<usize>> = vec![Vec::new(); nodes(&plan.graph).len()];
        for edge in edges(&plan.graph) {
            if let Some(list) = successors.get_mut(edge.from as usize) {
                if !list.contains(&(edge.to as usize)) {
                    list.push(edge.to as usize);
                }
            }
        }
        let connection_ids = plan.connection_ids();
        Self { plan, results, skip, connection_ids, nodes_of_script, output_nodes, successors }
    }

    /// The index of the connection of a node
    fn connection_of(&self, node: usize) -> usize {
        nodes(&self.plan.graph).get(node).map_or(usize::MAX, |node| node.connection as usize)
    }

    /// The key that a script reports once it is done: its reusable key if it has a result
    fn done_key(&self, script: u32) -> Option<String> {
        self.plan.result_node(script)?;
        let key = self.results.keys.get(script as usize)?.as_ref()?;
        key.reusable.then(|| key.key.clone())
    }
}

/// A statement that runs, what its run registers once it ended
struct RunningStatement {
    index: usize,
    script: u32,
    script_key: ScriptKey,
    query_id: QueryId,
    trace: StatementTrace,
    /// Is it the last output of its script?
    output: bool,
    visualization: Option<ScriptVisualization>,
    /// The stored file that holds the result of the script, see `Workbook::register_script_result`
    result_file: Option<String>,
    /// Is its result analyzed?
    analyzes: bool,
    /// The path of the file that its result is written to, before the nodes that scan it start
    materialization: Option<String>,
}

/// What a run does with the results of the scripts of its plan, decided before the scripts run
struct ScriptResults {
    /// The result keys of the scripts, by feed index
    keys: Vec<Option<ResultKey>>,
    /// The scripts whose stored results the run reuses, with their files
    reused: BTreeMap<u32, String>,
    /// The names of the new files of the scripts that run, the keys of the scripts that reference them cover the names
    new_files: BTreeMap<u32, String>,
}

/// Why a run leaves a script out before it runs. The scripts that follow the script don't run either.
enum LeftOut {
    /// The script is skipped for a reason, it keeps the result that it shows
    Skipped(&'static str),
    /// The script can't be planned, it fails with the message
    Unplannable(String),
}

/// A run of a workbook
struct Run<H: RunHost> {
    host: Rc<H>,
    workbook: Rc<RefCell<Workbook>>,
    options: RunOptions,
    /// Was the run cancelled?
    cancelled: Cell<bool>,
    /// Did the run end?
    ended: Cell<bool>,
    /// The queries that run, a cancelled one leaves
    running: RefCell<BTreeSet<QueryId>>,
    /// The queries that ended with a result to analyze: their analyses may still run, a Stop stops them
    analyzed: RefCell<Vec<QueryId>>,
    workbook_id: String,
    /// The files, keys, sessions and connections of the scripts when the run started, in feed order
    files: Vec<String>,
    keys: Vec<ScriptKey>,
    sessions: Vec<SessionHandle>,
    connections: Vec<String>,
    state: RefCell<RunState>,
    /// What last happened to every script, by feed index, see `report`
    events: RefCell<Vec<Option<ScriptEvent>>>,
    /// The first failure of a script: the run goes on with the scripts that don't follow the failed ones and fails with
    /// it once it ended
    script_failure: RefCell<Option<RunFailure>>,
    /// Did the run hand a statement to the host?
    launched: Cell<bool>,
    /// The traces of the log of the scripts, by feed index, from their first statement on
    traces: RefCell<BTreeMap<u32, u64>>,
    /// The pins of the files that the run reads, scans and writes, by the ids of the host, released once the run ended
    pins: RefCell<Vec<u64>>,
    /// The transient files of the results that the run materializes, removed once it released its pins
    transient: RefCell<Vec<String>>,
    /// The failure that stops the run, e.g. a change of the workbook. A failed statement fails its script only.
    stopped: RefCell<Option<RunFailure>>,
    /// The first plan of a run that opens the workbook: a run that fails or stops reads the stored results of the
    /// scripts that it didn't finish over it
    first_plan: RefCell<Option<Rc<Plan>>>,
    /// The scripts whose stored results failed to read, they show the error
    failed_reads: RefCell<BTreeSet<u32>>,
}

/// A run that started. Dropping the handle doesn't stop the run.
pub struct RunHandle<H: RunHost> {
    run: Rc<Run<H>>,
}

impl<H: RunHost> RunHandle<H> {
    /// Stop the run: the running statements are cancelled, the run ends once they ended
    pub fn cancel(&self) {
        let run = &self.run;
        if run.ended.get() || run.cancelled.replace(true) {
            return;
        }
        run.emit(|state| state.phase = RunPhase::Stopping);
        run.cancel_running();
        run.stop_analyses();
    }
}

/// Start a run of the scripts of a workbook. The returned future runs it, the handle stops it.
pub fn start_run<H: RunHost>(
    host: Rc<H>,
    workbook: Rc<RefCell<Workbook>>,
    options: RunOptions,
) -> (RunHandle<H>, impl Future<Output = RunResult> + 'static) {
    let (workbook_id, files, keys, sessions, connections): (_, Vec<String>, _, _, _) = match workbook.try_borrow() {
        Ok(workbook) => (
            workbook.id().to_string(),
            workbook.scripts().iter().map(|script| script.file_name().to_string()).collect(),
            workbook.scripts().iter().map(|script| script.key()).collect(),
            workbook.scripts().iter().map(|script| script.session().clone()).collect(),
            workbook.scripts().iter().map(|script| script.connection().connection_id.clone()).collect(),
        ),
        Err(_) => (String::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new()),
    };
    let events = vec![None; files.len()];
    let run = Rc::new(Run {
        host,
        workbook,
        options,
        cancelled: Cell::new(false),
        ended: Cell::new(false),
        running: RefCell::default(),
        analyzed: RefCell::default(),
        workbook_id,
        files,
        keys,
        sessions,
        connections,
        state: RefCell::default(),
        events: RefCell::new(events),
        script_failure: RefCell::default(),
        launched: Cell::new(false),
        traces: RefCell::default(),
        pins: RefCell::default(),
        transient: RefCell::default(),
        stopped: RefCell::default(),
        first_plan: RefCell::default(),
        failed_reads: RefCell::default(),
    });
    let handle = RunHandle { run: run.clone() };
    (handle, async move { run.execute().await })
}

/// The details of a log message
type Details = Vec<(String, String)>;

fn detail(key: &str, value: impl Into<String>) -> (String, String) {
    (key.to_string(), value.into())
}

impl<H: RunHost> Run<H> {
    fn log(&self, level: LogLevel, message: &str, details: Details) {
        let details: Vec<(&str, &str)> = details.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        self.host.log(level, message, &details);
    }

    /// The trace of the next statement of a script: a new span of the trace of the script
    fn statement_trace(&self, script: u32) -> Result<StatementTrace, RunFailure> {
        let known = self.traces.borrow().get(&script).copied();
        let trace = self.host.new_trace(known).map_err(|error| RunFailure::from_host(&error))?;
        self.traces.borrow_mut().insert(script, trace.trace_id);
        Ok(trace)
    }

    /// Change the state and report it
    fn emit(&self, change: impl FnOnce(&mut RunState)) {
        if matches!(self.options.kind, RunKind::Script(_)) {
            return;
        }
        let state = {
            let mut state = self.state.borrow_mut();
            change(&mut state);
            state.clone()
        };
        self.host.state(&state);
    }

    fn file(&self, script: u32) -> String {
        file_of(&self.files, script)
    }

    /// Something happened to a script: its event goes to the host, the state follows it. The last event of a script ends
    /// it, what comes after it is dropped, e.g. a script that failed is no skipped one.
    fn report(&self, script: u32, event: ScriptEvent) {
        if self.has_ended(script) {
            return;
        }
        if let Some(last) = self.events.borrow_mut().get_mut(script as usize) {
            *last = Some(event.clone());
        }
        let file = self.file(script);
        if event.ends_script() {
            if let ScriptEvent::Failed { failure } = &event {
                self.script_failure.borrow_mut().get_or_insert_with(|| failure.clone());
            }
            self.emit(|state| {
                let waited = state.waiting_files.contains(&file);
                state.waiting_files.retain(|waiting| *waiting != file);
                match &event {
                    ScriptEvent::Done { .. } | ScriptEvent::Skipped { needs_connection: false, .. } => {
                        state.completed_scripts += 1
                    }
                    // A run of some scripts also reuses the results of scripts that it doesn't count
                    ScriptEvent::Cached { .. } => state.completed_scripts += waited as usize,
                    ScriptEvent::Skipped { needs_connection: true, .. } => {
                        state.skipped_files.push(file.clone());
                        state.skipped_scripts = state.skipped_files.len();
                    }
                    ScriptEvent::Failed { failure } => {
                        state.failed.push(ScriptFailure { file: file.clone(), message: failure.message.clone() })
                    }
                    _ => {}
                }
            });
        }
        self.host.script_event(&file, &event);
    }

    /// Did a script end in the run?
    fn has_ended(&self, script: u32) -> bool {
        let events = self.events.borrow();
        events.get(script as usize).and_then(Option::as_ref).is_some_and(ScriptEvent::ends_script)
    }

    /// Did a script start in the run and didn't end?
    fn script_runs(&self, script: u32) -> bool {
        matches!(self.events.borrow().get(script as usize), Some(Some(ScriptEvent::Started)))
    }

    fn connection_of(&self, script: u32) -> &str {
        self.connections.get(script as usize).map(String::as_str).unwrap_or_default()
    }

    /// The file of the script of a run of one script
    fn target_file(&self) -> Option<&str> {
        match self.options.kind {
            RunKind::Script(target) => self.files.get(target as usize).map(String::as_str),
            _ => None,
        }
    }

    /// Does the run use the stored result of a script whatever its key? It does for a script of a connection that can't
    /// run, and a run of one script does for the scripts of other connections than the one of that script. A refresh
    /// reuses nothing.
    fn uses_any_stored_result(&self, script: u32) -> bool {
        let connection = self.connection_of(script);
        let other_connection =
            matches!(self.options.kind, RunKind::Script(target) if self.connection_of(target) != connection);
        !self.options.refresh && (other_connection || !self.host.can_run(connection))
    }

    /// The query of the result that a script shows if that result is the stored file of a name: it was read from the
    /// file or written to it
    fn shown_file_result(&self, script: u32, file: &str) -> Option<QueryId> {
        let key = self.keys.get(script as usize)?;
        let workbook = self.workbook.try_borrow().ok()?;
        let script = workbook.script(*key)?;
        (script.latest_result_file() == Some(file))
            .then(|| script.latest_result_query_id())
            .flatten()
            .map(QueryId::from)
    }

    /// Show a query on its script. The script keeps the result of its file when a later query failed, e.g. a refresh
    /// without the connection or a script that a failed script blocked: the card shows that query again.
    fn show_query(&self, script: u32, query_id: QueryId) -> Result<(), RunFailure> {
        let Some(key) = self.keys.get(script as usize).copied() else { return Ok(()) };
        let shown = self
            .workbook
            .try_borrow()
            .ok()
            .and_then(|workbook| workbook.script(key).map(|script| script.latest_query_id()))
            .flatten();
        if shown == Some(query_id as u32) {
            return Ok(());
        }
        self.change(|workbook| workbook.register_query(key, query_id as u32))
    }

    fn check_cancelled(&self) -> Result<(), RunFailure> {
        if self.cancelled.get() {
            Err(RunFailure::cancelled())
        } else {
            Ok(())
        }
    }

    /// Yield to the host, a cancelled run stops
    async fn cooperate(&self) -> Result<(), RunFailure> {
        self.check_cancelled()?;
        self.host.cooperate().await;
        self.check_cancelled()
    }

    /// Change the workbook with one of its methods and tell the host, with the effects of the change. A failed change
    /// fails the run.
    fn change(
        &self,
        change: impl FnOnce(&mut Workbook) -> dashql_core::error::Result<WorkbookOutcome>,
    ) -> Result<(), RunFailure> {
        let outcome = {
            let mut workbook = self.workbook.try_borrow_mut().map_err(|_| RunFailure::error("The workbook is busy"))?;
            change(&mut workbook).map_err(|error| RunFailure::error(error.message))?
        };
        if outcome.changed || !outcome.effects.is_empty() {
            self.host.workbook_changed(outcome.effects, false);
        }
        Ok(())
    }

    /// Cancel the queries that run. The run waits for them where it waits for their results.
    fn cancel_running(&self) {
        let running = std::mem::take(&mut *self.running.borrow_mut());
        for query_id in running {
            self.host.cancel(query_id);
        }
    }

    /// A query of the run ended with a result whose analysis may still run
    fn analyzes(&self, query_id: QueryId) {
        self.analyzed.borrow_mut().push(query_id);
    }

    /// Stop the analyses of the results of the run that still run, the run doesn't wait for them
    fn stop_analyses(&self) {
        let analyzed = std::mem::take(&mut *self.analyzed.borrow_mut());
        for query_id in analyzed {
            self.host.cancel(query_id);
        }
    }

    /// Check that the workbook keeps its scripts, their order and their sessions. With the versions, the planned
    /// scripts keep the text of the plan. The catalog may move on, the plan holds the statements as written and the
    /// catalog follows them while they run.
    fn validate(&self, graph: &ExecutionGraphT, versions: bool) -> Result<(), RunFailure> {
        let changed = || RunFailure::error("Workbook changed during execution");
        if !self.host.workbook_live() {
            return Err(changed());
        }
        let workbook = self.workbook.try_borrow().map_err(|_| changed())?;
        let scripts = workbook.scripts();
        if scripts.len() != self.files.len()
            || scripts.iter().zip(&self.files).any(|(script, file)| script.file_name() != file)
        {
            return Err(changed());
        }
        for (index, script) in scripts.iter().enumerate() {
            let same = self.keys.get(index) == Some(&script.key())
                && self.sessions.get(index).is_some_and(|session| Rc::ptr_eq(session, script.session()));
            if !same {
                return Err(RunFailure::error(format!(
                    "Workbook script changed during execution: {}",
                    self.file(index as u32)
                )));
            }
        }
        let planned = graph.scripts.as_deref().unwrap_or_default();
        if planned.len() != scripts.len() {
            return Err(changed());
        }
        if !versions {
            return Ok(());
        }
        for (index, (metadata, script)) in planned.iter().zip(scripts).enumerate() {
            if !metadata.planned {
                continue;
            }
            let text_version = script.session().try_borrow().map(|session| session.text_version()).ok();
            if metadata.script_id != script.key()
                || Some(metadata.text_version) != text_version
                || metadata.analyzed_text_version != metadata.text_version
            {
                return Err(RunFailure::error(format!("Stale execution plan: {}", self.file(index as u32))));
            }
        }
        Ok(())
    }

    /// Plan the scripts. A catalog update may have landed since the preparation, the scripts with outdated analyses
    /// analyze first.
    fn plan(&self, targets: Option<&[u32]>, provided: &[u32], files: &[(u32, String)]) -> Result<Rc<Plan>, RunFailure> {
        let busy = || RunFailure::error("The workbook is busy");
        let analyzed = self.workbook.try_borrow_mut().map_err(|_| busy())?.analyze_outdated_scripts();
        if analyzed {
            self.host.workbook_changed(Vec::new(), true);
        }
        // A plan of every script plans what it can, a script that can't be planned leaves the others alone
        let tolerant = targets.is_none();
        let mount_prefix = self.host.mount_prefix().unwrap_or_default();
        let request = RunPlanRequest {
            targets,
            materialized: provided,
            mount_prefix: &mount_prefix,
            materialization_files: files,
            tolerant,
        };
        let graph = self.workbook.try_borrow().map_err(|_| busy())?.plan_run(&request);
        if !graph.valid && !tolerant {
            return Err(RunFailure::plan(describe_plan_errors(&graph, &self.files)));
        }
        let plan = Plan::new(graph, &self.files, self.target_file());
        // A run that names its scripts needs all their visualizations, the other runs go on without the scripts
        if !plan.undecodable.is_empty() && self.options.kind.names_scripts() {
            return Err(RunFailure::error("Invalid captured visualization metadata"));
        }
        Ok(Rc::new(plan))
    }

    /// Decide what the run does with the results of the scripts, in the order of their references: the key of a script
    /// covers the files of the scripts that it references.
    ///
    /// A script reuses the stored result of its key if it doesn't follow a script that runs. A script of a connection
    /// that can't run doesn't run and neither does one that the run leaves out, they can't change what the scripts
    /// after them read. Every other script with a result writes a new file, the run names it now. A script without a
    /// result node, e.g. one that another script inlines, or one that the run leaves out keeps its stored file.
    async fn decide_results(
        &self,
        plan: &Plan,
        left_out: &BTreeMap<u32, LeftOut>,
    ) -> Result<ScriptResults, RunFailure> {
        let mut reused: BTreeMap<u32, String> = BTreeMap::new();
        let mut new_files: BTreeMap<u32, String> = BTreeMap::new();
        if !self.host.has_results() {
            return Ok(ScriptResults { keys: vec![None; self.files.len()], reused, new_files });
        }
        let follows = script_follows(&plan.graph, self.files.len());
        let may_run = |script: u32| self.host.can_run(self.connection_of(script)) && !left_out.contains_key(&script);
        let mut keys = ResultKeys::new(&plan.graph);
        for script in keys.order() {
            let Some(own_key) = keys.derive(script) else { continue };
            let result_node = plan.result_node(script).filter(|_| !left_out.contains_key(&script));
            let any_key = self.uses_any_stored_result(script);
            let follows_running = follows
                .get(script as usize)
                .is_some_and(|earlier| earlier.iter().any(|e| may_run(*e) && !reused.contains_key(e)));
            let may_reuse = !self.options.refresh && own_key.reusable && !follows_running;

            let stored = if any_key || may_reuse || result_node.is_none() {
                self.find_stored_result(script).await
            } else {
                None
            };
            self.check_cancelled()?;
            let mut key = own_key.clone();
            if let Some(file) = stored.as_ref().filter(|_| any_key) {
                key.use_file(script, &file.key);
            }
            let Some(result_node) = result_node else {
                keys.set(script, key, stored.map(|file| file.covered_name().to_string()));
                continue;
            };
            // Someone else computed an imported result, a run that can compute it here does so
            let file =
                stored.filter(|file| may_reuse && file.key == key.key).filter(|file| any_key || file.origin.is_none());
            if let Some(file) = file {
                // A script that shows the result of the file already keeps it, a read would load the same rows again
                let query_id = match self.shown_file_result(script, &file.name) {
                    Some(query_id) => {
                        self.show_query(script, query_id)?;
                        Some(query_id)
                    }
                    None => self.read_stored_result(plan, script, result_node, &file).await?,
                };
                if let Some(query_id) = query_id {
                    if key.key != own_key.key {
                        self.log(
                            LogLevel::Info,
                            "A script uses its stored result of another key",
                            vec![
                                detail("workbookId", self.workbook_id.clone()),
                                detail("script", self.file(script)),
                                detail("key", own_key.key.clone()),
                                detail("storedKey", file.key.clone()),
                            ],
                        );
                    }
                    self.report(script, ScriptEvent::Cached { key: key.key.clone(), query_id });
                    self.cooperate().await?;
                    reused.insert(script, file.name.clone());
                    keys.set(script, key, Some(file.covered_name().to_string()));
                    continue;
                }
            }
            // The script runs, its result becomes a new file under its own key
            let name = self.host.mount_file_name(Some((self.file(script).as_str(), own_key.key.as_str())));
            new_files.insert(script, name.clone());
            keys.set(script, own_key, Some(name));
        }
        Ok(ScriptResults { keys: keys.into_keys(), reused, new_files })
    }

    /// Look up the stored result of a script, its file stays pinned until the run released its files. The status names
    /// the script meanwhile.
    async fn find_stored_result(&self, script: u32) -> Option<StoredFile> {
        let file = self.file(script);
        self.emit(|state| state.step = Some(RunStep::Checking { file: file.clone() }));
        let retained = self.host.result_retain(&file).await.ok().flatten()?;
        self.pins.borrow_mut().push(retained.id);
        Some(retained.file)
    }

    /// Run the workbook and report how it ended
    async fn execute(self: Rc<Self>) -> RunResult {
        let started = perf_marks::begin();
        let mut result = self.run().await;
        if result.is_err() {
            self.read_unfinished().await;
        }
        // No statement runs any more once the run ended or failed, so none writes a file past the release of its pin
        self.release_files().await;
        perf_marks::end("run:workbook", || self.workbook_id.clone(), started);
        if self.cancelled.get() {
            result = Err(match result {
                Ok(()) => RunFailure::cancelled(),
                Err(failure) => RunFailure { kind: RunFailureKind::Cancelled, ..failure },
            });
        }
        let failure = result.err();
        self.emit(|state| {
            state.step = None;
            state.waiting_files.clear();
            match &failure {
                None => {
                    state.phase = RunPhase::Succeeded;
                    state.active_file_name = None;
                    state.active_statement_index = None;
                    state.active_statement_count = None;
                }
                Some(failure) if failure.kind == RunFailureKind::Cancelled => state.phase = RunPhase::Cancelled,
                Some(failure) => {
                    state.phase = RunPhase::Failed;
                    state.error = Some(failure.message.clone());
                }
            }
        });
        // The analyses of the results run on, a run that ended stops none
        self.ended.set(true);
        self.analyzed.borrow_mut().clear();
        RunResult { failure, launched: self.launched.get() }
    }

    /// The steps of a run: analyze the scripts, find the ones to run, plan them, decide which of them reuse their stored
    /// results, plan the others over the files of the reused results and run their statements.
    async fn run(&self) -> Result<(), RunFailure> {
        self.begin().await?;
        self.analyze_scripts().await?;
        let targets = self.find_targets()?;
        if targets.as_ref().is_some_and(Vec::is_empty) {
            return Ok(());
        }
        // The first plan checks the scripts and gives the result keys
        let plan = self.plan(targets.as_deref(), &[], &[])?;
        if self.options.kind == RunKind::Open {
            *self.first_plan.borrow_mut() = Some(plan.clone());
        }
        let left_out = self.leave_out_scripts(&plan, targets.is_none());
        self.wait_for_scripts(targets.as_deref(), &left_out);
        if let (Some(file), Some(targets)) = (self.target_file(), &targets) {
            if !targets.iter().any(|target| plan.has_statements(*target)) {
                return Err(RunFailure::plan(format!("{file} holds no statement")));
            }
        }
        self.validate(&plan.graph, true)?;
        self.check_cancelled()?;

        let deciding = perf_marks::begin();
        let results = self.decide_results(&plan, &left_out).await;
        perf_marks::end("run:decideResults", || self.workbook_id.clone(), deciding);
        let results = results?;
        let to_plan: Option<Vec<u32>> = targets
            .as_ref()
            .map(|targets| targets.iter().copied().filter(|target| !results.reused.contains_key(target)).collect());
        if to_plan.as_ref().is_some_and(Vec::is_empty) {
            return Ok(());
        }
        let plan = self.plan_with_files(plan, to_plan.as_deref(), &results).await?;
        // The scripts without statements are done
        for script in targets.unwrap_or_else(|| (0..self.files.len() as u32).collect()) {
            if !plan.has_statements(script) {
                self.report(script, ScriptEvent::Done { key: None, query_id: None });
            }
        }

        let can_run = |connection: &str| self.host.can_run(connection);
        let mut skip = skipped_nodes(&plan.graph, |script| left_out.contains_key(&script), can_run);
        let follows = script_follows(&plan.graph, self.files.len());
        self.report_blocked(&follows, &left_out);
        self.report_planned(&plan, &skip, &follows);
        let failed_setups = self.prepare_connections(&plan, &skip).await?;
        if !failed_setups.is_empty() {
            let can_run = |connection: &str| can_run(connection) && !failed_setups.contains(connection);
            skip = skipped_nodes(&plan.graph, |script| left_out.contains_key(&script), can_run);
        }
        let skipped = self.report_skipped(&plan, &skip, &left_out, &failed_setups, &results.keys);
        if self.options.kind == RunKind::Open {
            self.read_stored_results(&plan, &skipped, true).await?;
        }
        self.run_statements(&RunningPlan::new(plan, self.files.len(), results, skip)).await
    }

    /// Report the start of the run
    async fn begin(&self) -> Result<(), RunFailure> {
        // The runs of every script replace every result, the others only what they plan
        let every = matches!(self.options.kind, RunKind::Workbook | RunKind::Open);
        self.emit(|state| {
            state.total_scripts = self.files.len();
            state.step = Some(RunStep::Analyzing);
            if every {
                state.waiting_files = self.files.clone();
            }
        });
        // Let the host paint the running state before the analysis and the planning
        self.cooperate().await?;
        let offline: BTreeSet<&str> =
            self.connections.iter().map(String::as_str).filter(|connection| !self.host.can_run(connection)).collect();
        if !offline.is_empty() {
            let reuses = !self.options.refresh && self.host.has_results();
            let (level, message) = if reuses {
                (LogLevel::Info, "Running without connections, their scripts use their stored results")
            } else {
                (LogLevel::Warn, "Running without connections, their scripts reuse no results")
            };
            self.log(
                level,
                message,
                vec![
                    detail("workbookId", self.workbook_id.clone()),
                    detail("connections", offline.into_iter().collect::<Vec<_>>().join(", ")),
                    detail("refresh", self.options.refresh.to_string()),
                    detail("results", self.host.has_results().to_string()),
                ],
            );
        }
        Ok(())
    }

    /// Analyze the scripts with outdated analyses, a slider that changes an input reruns without analyzing the rest. A
    /// script that doesn't analyze fails a run that names its scripts, the other runs go on without it.
    async fn analyze_scripts(&self) -> Result<(), RunFailure> {
        let analyzed =
            self.workbook.try_borrow_mut().map_err(|_| RunFailure::error("The workbook is busy"))?.analyze_for_run();
        if analyzed != Ok(false) {
            self.host.workbook_changed(Vec::new(), true);
        }
        if self.options.kind.names_scripts() {
            analyzed.map_err(RunFailure::error)?;
        }
        self.emit(|state| state.step = Some(RunStep::Planning));
        self.cooperate().await
    }

    /// The scripts that the run targets, none for every script. The scripts that it names run with the scripts that
    /// create or write the relations they read.
    fn find_targets(&self) -> Result<Option<Vec<u32>>, RunFailure> {
        let dataflow = || {
            let workbook = self.workbook.try_borrow().map_err(|_| RunFailure::error("The workbook is busy"))?;
            Ok::<_, RunFailure>(workbook.dataflow())
        };
        Ok(match &self.options.kind {
            RunKind::Workbook | RunKind::Open => None,
            RunKind::Scripts(scripts) => Some(required_scripts(&dataflow()?, scripts)),
            RunKind::Script(script) => Some(required_scripts(&dataflow()?, &[*script])),
            RunKind::Inputs(inputs) => {
                let affected = affected_scripts(&dataflow()?, inputs);
                self.emit(|state| state.total_scripts = affected.len());
                Some(affected)
            }
        })
    }

    /// The scripts that the run leaves out. A run of every script skips the scripts that run only on request
    /// (`@manual`). The scripts that can't be planned, those whose analysis or references fail and those whose
    /// visualizations don't decode, fail on their own; a run that opens the workbook shows their stored results
    /// instead. A run that names its scripts failed with them already.
    fn leave_out_scripts(&self, plan: &Plan, every: bool) -> BTreeMap<u32, LeftOut> {
        let mut left_out: BTreeMap<u32, LeftOut> = BTreeMap::new();
        if self.options.kind == RunKind::Open {
            let reason = "its visualization doesn't decode";
            left_out.extend(plan.undecodable.iter().map(|script| (*script, LeftOut::Skipped(reason))));
        }
        if every {
            for (script, session) in self.sessions.iter().enumerate() {
                if has_manual_tag(session.borrow().script()) {
                    left_out.insert(script as u32, LeftOut::Skipped("runs only on request"));
                }
            }
        }
        if self.options.kind != RunKind::Open && !self.options.kind.names_scripts() {
            for diagnostic in plan.graph.diagnostics.iter().flatten().filter(|d| d.error && d.script != NONE) {
                let message = diagnostic.message.clone().unwrap_or_else(|| "The script can't be planned".to_string());
                left_out.entry(diagnostic.script).or_insert(LeftOut::Unplannable(message));
            }
            for script in &plan.undecodable {
                let message = "The visualization of the script doesn't decode";
                left_out.entry(*script).or_insert_with(|| LeftOut::Unplannable(message.to_string()));
            }
        }
        for (script, reason) in &left_out {
            if let LeftOut::Unplannable(message) = reason {
                self.report(*script, ScriptEvent::Failed { failure: RunFailure::plan(message.clone()) });
            }
        }
        left_out
    }

    /// The scripts that the run targets wait for it, the scripts that it leaves out keep their results
    fn wait_for_scripts(&self, targets: Option<&[u32]>, left_out: &BTreeMap<u32, LeftOut>) {
        let waits = |script: &u32| targets.is_none_or(|t| t.contains(script)) && !left_out.contains_key(script);
        let waiting = (0..self.files.len() as u32).filter(waits).map(|script| self.file(script)).collect();
        self.emit(|state| state.waiting_files = waiting);
    }

    /// The plan of the scripts that run. It scans the files of the reused results, and a result that the run
    /// materializes for another script is written to the new file of its script, to a transient file without a key.
    async fn plan_with_files(
        &self,
        first: Rc<Plan>,
        targets: Option<&[u32]>,
        results: &ScriptResults,
    ) -> Result<Rc<Plan>, RunFailure> {
        let materializations = first.graph.materializations.as_deref().unwrap_or_default();
        let writes = self.host.mount_prefix().is_some() && !materializations.is_empty();
        if results.reused.is_empty() && !writes {
            return Ok(first);
        }
        let mut files = results.reused.clone();
        if writes {
            for materialization in materializations {
                files.entry(materialization.script).or_insert_with(|| {
                    results.new_files.get(&materialization.script).cloned().unwrap_or_else(|| {
                        let name = self.host.mount_file_name(None);
                        self.transient.borrow_mut().push(name.clone());
                        name
                    })
                });
            }
        }
        self.emit(|state| state.step = Some(RunStep::Planning));
        self.cooperate().await?;
        let reused: Vec<u32> = results.reused.keys().copied().collect();
        let plan = self.plan(targets, &reused, &files.into_iter().collect::<Vec<_>>())?;
        // The keys, the reused results and the names of the files come from the first plan. A script that changed
        // during the lookups of the results would run its new text under the key of its old one.
        if !same_keyed_scripts(&first.graph, &plan.graph) {
            return Err(RunFailure::error("Workbook changed during execution"));
        }
        Ok(plan)
    }

    /// The scripts that follow a script that can't be planned don't run, they show why: the first such script in feed
    /// order that they follow. The scripts follow earlier ones only.
    fn report_blocked(&self, follows: &[BTreeSet<u32>], left_out: &BTreeMap<u32, LeftOut>) {
        let mut blocked_by: BTreeMap<u32, (u32, &str)> = BTreeMap::new();
        for (script, message) in left_out {
            if let LeftOut::Unplannable(message) = message {
                blocked_by.insert(*script, (*script, message));
            }
        }
        for (script, earlier) in follows.iter().enumerate() {
            let script = script as u32;
            if left_out.contains_key(&script) {
                continue;
            }
            if let Some((by, message)) = earlier.iter().filter_map(|e| blocked_by.get(e).copied()).min() {
                blocked_by.insert(script, (by, message));
                self.report(script, ScriptEvent::Blocked { by: self.file(by), message: message.to_string() });
            }
        }
    }

    /// Report the scripts that run with the scripts that they follow
    fn report_planned(&self, plan: &Plan, skip: &BTreeSet<u32>, follows: &[BTreeSet<u32>]) {
        let scripts: BTreeSet<u32> = nodes(&plan.graph)
            .iter()
            .enumerate()
            .filter(|(index, _)| !skip.contains(&(*index as u32)))
            .map(|(_, node)| node.script)
            .collect();
        for script in scripts {
            let earlier = follows.get(script as usize).into_iter().flatten();
            self.report(script, ScriptEvent::Planned { follows: earlier.map(|e| self.file(*e)).collect() });
        }
    }

    /// Set up the connections that statements run on at once, if the host sets them up. The connections whose setup
    /// failed.
    async fn prepare_connections(&self, plan: &Plan, skip: &BTreeSet<u32>) -> Result<BTreeSet<String>, RunFailure> {
        let mut failed = BTreeSet::new();
        if !self.host.prepares_connections() {
            return Ok(failed);
        }
        let connection_ids = plan.connection_ids();
        let mut needed: Vec<String> = Vec::new();
        for (index, node) in nodes(&plan.graph).iter().enumerate() {
            let Some(connection) = connection_ids.get(node.connection as usize) else { continue };
            if !skip.contains(&(index as u32)) && !needed.contains(connection) {
                needed.push(connection.clone());
            }
        }
        if !needed.is_empty() {
            self.emit(|state| state.step = Some(RunStep::Connecting { connections: needed.clone() }));
        }
        let setups = join_all(needed.iter().map(|connection| self.host.prepare_connection(connection))).await;
        for (connection, setup) in needed.into_iter().zip(setups) {
            if let Err(error) = setup {
                self.log(
                    LogLevel::Warn,
                    "A connection of the run could not be set up",
                    vec![
                        detail("workbookId", self.workbook_id.clone()),
                        detail("connectionId", connection.clone()),
                        detail("error", error.message()),
                    ],
                );
                failed.insert(connection);
            }
        }
        self.check_cancelled()?;
        Ok(failed)
    }

    /// Report the scripts that the run skips, with the reasons. Returns them.
    fn report_skipped(
        &self,
        plan: &Plan,
        skip: &BTreeSet<u32>,
        left_out: &BTreeMap<u32, LeftOut>,
        failed_setups: &BTreeSet<String>,
        keys: &[Option<ResultKey>],
    ) -> Vec<u32> {
        // The nodes run in the order of the feed. A script that failed or follows a failed one ended already.
        let script_of = |node: &u32| nodes(&plan.graph).get(*node as usize).map(|node| node.script);
        let mut skipped: Vec<u32> = skip.iter().filter_map(script_of).filter(|s| !self.has_ended(*s)).collect();
        skipped.dedup();
        if skipped.is_empty() {
            return skipped;
        }
        // The scripts that are left out and those that follow them need no connection
        let without_connection: BTreeSet<u32> =
            skipped_nodes(&plan.graph, |script| left_out.contains_key(&script), |_| true)
                .iter()
                .filter_map(script_of)
                .collect();
        let opens = self.options.kind == RunKind::Open;
        let reason = |script: u32| {
            let connection = self.connection_of(script);
            if let Some(LeftOut::Skipped(reason)) = left_out.get(&script) {
                return reason.to_string();
            }
            if failed_setups.contains(connection) {
                return "its connection could not be set up".to_string();
            }
            if self.host.can_run(connection) {
                return "follows a skipped script".to_string();
            }
            // Why it doesn't use a stored result, with the key that the run looked for
            match keys.get(script as usize).and_then(Option::as_ref) {
                None => "no stored result".to_string(),
                Some(key) if !key.reusable => format!("result not reusable, key {}", key.key),
                Some(key) => format!("no stored result of key {}", key.key),
            }
        };
        let reasons: Vec<(u32, String)> = skipped.iter().map(|script| (*script, reason(*script))).collect();
        let described: Vec<String> =
            reasons.iter().map(|(script, reason)| format!("{} ({reason})", self.file(*script))).collect();
        self.log(
            LogLevel::Info,
            if opens {
                "Showing the stored results of the scripts that don't run"
            } else {
                "Skipping the scripts that don't run"
            },
            vec![detail("workbookId", self.workbook_id.clone()), detail("scripts", described.join(", "))],
        );
        for (script, reason) in reasons {
            let needs_connection = !opens && !without_connection.contains(&script);
            self.report(script, ScriptEvent::Skipped { reason, needs_connection });
        }
        skipped
    }

    /// A run that opens the workbook and failed or stopped shows the stored results of the scripts that it didn't
    /// finish: a script that failed shows its error and one that ran to its end its result, every other script reads its
    /// stored result if it shows none yet. The reads after a Stop run to their end, a Stop during the reads after a
    /// failure stops them.
    async fn read_unfinished(&self) {
        let Some(plan) = self.first_plan.borrow_mut().take() else { return };
        let finished = |script: &u32| {
            matches!(
                self.events.borrow().get(*script as usize),
                Some(Some(ScriptEvent::Done { .. } | ScriptEvent::Failed { .. }))
            ) || self.failed_reads.borrow().contains(script)
        };
        let scripts: Vec<u32> = (0..self.files.len() as u32).filter(|script| !finished(script)).collect();
        if let Err(failure) = self.read_stored_results(&plan, &scripts, !self.cancelled.get()).await {
            self.log(
                LogLevel::Info,
                "Reading the stored results of the scripts that the run didn't finish stopped",
                vec![detail("workbookId", self.workbook_id.clone()), detail("error", failure.message)],
            );
        }
    }

    /// Pin a file below the mount prefix until the run released its files
    async fn pin(&self, path: &str) -> Result<(), RunFailure> {
        let pin = self.host.mount_pin(path).await.map_err(|error| RunFailure::from_host(&error))?;
        self.pins.borrow_mut().push(pin);
        Ok(())
    }

    /// Release the files that the run pinned, then remove its transient files, which nobody pins any more
    async fn release_files(&self) {
        let pins = std::mem::take(&mut *self.pins.borrow_mut());
        for pin in pins {
            self.host.result_release(pin).await;
        }
        let transient = std::mem::take(&mut *self.transient.borrow_mut());
        for name in transient {
            self.host.mount_remove(&name).await;
        }
    }

    /// Read the stored results of scripts that don't run and show no result yet, whatever their keys, in feed order. A
    /// script whose visualization doesn't decode reads nothing. Reads that aren't `stoppable` go on after the run was
    /// cancelled.
    async fn read_stored_results(&self, plan: &Plan, scripts: &[u32], stoppable: bool) -> Result<(), RunFailure> {
        if !self.host.has_results() {
            return Ok(());
        }
        self.validate(&plan.graph, true)?;
        // The files are read in feed order
        for script in scripts.iter().copied().collect::<BTreeSet<_>>() {
            let Some(node) = plan.result_node(script) else { continue };
            if plan.undecodable.contains(&script) || self.shows_result(script) {
                continue;
            }
            let stored = self.find_stored_result(script).await;
            if stoppable {
                self.check_cancelled()?;
            }
            let Some(file) = stored else { continue };
            self.read_stored_result(plan, script, node, &file).await?;
            if stoppable {
                self.cooperate().await?;
            } else {
                self.host.cooperate().await;
            }
        }
        Ok(())
    }

    /// Does a script show a result already, e.g. of a run before the workbook opened?
    fn shows_result(&self, script: u32) -> bool {
        let Some(key) = self.keys.get(script as usize) else { return false };
        self.workbook
            .try_borrow()
            .is_ok_and(|workbook| workbook.script(*key).is_some_and(|script| script.latest_result_query_id().is_some()))
    }

    /// Read the stored result of a script and show it on the script. The query of the result, none if the file is gone.
    async fn read_stored_result(
        &self,
        plan: &Plan,
        script: u32,
        result_node: usize,
        file: &StoredFile,
    ) -> Result<Option<QueryId>, RunFailure> {
        let Some(node) = nodes(&plan.graph).get(result_node) else { return Ok(None) };
        let Some(mut statement) = plan.statements.get(result_node).cloned() else { return Ok(None) };
        statement.cached = true;
        let Some(script_key) = self.keys.get(script as usize).copied() else { return Ok(None) };
        let mut details = vec![detail("workbookId", self.workbook_id.clone()), detail("key", file.key.clone())];
        details.extend(statement.log_fields());
        let trace = self.statement_trace(script)?;
        details.extend(trace.log_fields());
        let request = StatementRequest {
            connection_id: self.connection_of(script).to_string(),
            script_key,
            text: node.sql.clone().unwrap_or_default(),
            analyze_results: true,
            publish_results: true,
            result: Some(ResultRequest::Read { workbook_id: self.workbook_id.clone(), file: file.clone() }),
            planned: statement,
            trace,
        };
        self.launched.set(true);
        let (query_id, done) = self.host.execute(request);
        details.insert(1, detail("query", query_id.to_string()));
        self.log(LogLevel::Info, "Reusing the stored result of a script", details);
        self.running.borrow_mut().insert(query_id);
        // The status names the script while its file is read, a large result takes a while
        let file_name = self.file(script);
        self.emit(|state| state.step = Some(RunStep::Reading { file: file_name }));
        let read = done.await;
        self.running.borrow_mut().remove(&query_id);
        let has_result = match read {
            Ok(has_result) => {
                if has_result {
                    self.analyzes(query_id);
                }
                has_result
            }
            Err(failure) if failure.kind != FailureKind::StoredFileGone => {
                // The script shows the error of the query
                self.failed_reads.borrow_mut().insert(script);
                self.change(|workbook| workbook.register_query(script_key, query_id as u32))?;
                return Err(RunFailure::from_statement(query_id, failure));
            }
            Err(_) => {
                let runs = self.host.can_run(self.connection_of(script));
                let message = if runs {
                    "The stored result of a script is gone, running it"
                } else {
                    "The stored result of a script is gone, it needs its connection"
                };
                let mut details = vec![
                    detail("workbookId", self.workbook_id.clone()),
                    detail("query", query_id.to_string()),
                    detail("script", self.file(script)),
                    detail("key", file.key.clone()),
                ];
                details.extend(trace.log_fields());
                self.log(LogLevel::Info, message, details);
                return Ok(None);
            }
        };
        let visualization = plan.visualizations.get(result_node).cloned().flatten();
        self.change(|workbook| workbook.register_query(script_key, query_id as u32))?;
        self.change(|workbook| workbook.set_execution_visualization(script_key, visualization))?;
        if has_result {
            let file = Some(file.name.clone());
            self.change(|workbook| workbook.register_script_result(script_key, query_id as u32, file))?;
        }
        Ok(Some(query_id))
    }

    /// Run the statements of a plan across their connections.
    ///
    /// A statement starts when the ones that it follows are done, at most `max_concurrent_queries` statements run on a
    /// connection at once. The result of a materialized script is written as Parquet file and mounted before the
    /// statements that scan it start. The last output of every script registers as the result of the script. A failed
    /// or cancelled run cancels the running statements and ends once they ended, it writes no more files.
    async fn run_statements(&self, plan: &RunningPlan) -> Result<(), RunFailure> {
        let total = nodes(&plan.plan.graph).len().saturating_sub(plan.skip.len());
        self.emit(|state| {
            state.phase = RunPhase::Running;
            state.total_statements = total;
            state.step = None;
        });
        // Validate after the notifications, but before the first statement. Later edits belong to the next run.
        self.validate(&plan.plan.graph, true)?;
        self.mount_files(plan).await?;
        let max_running = plan.connection_ids.iter().map(|id| self.host.max_concurrent_queries(id).max(1)).collect();
        let mut schedule = Schedule::new(plan, self.files.len(), max_running);
        let mut running = FuturesUnordered::new();
        let mut yields = false;
        while !self.stopping() {
            // The ready statements of the connections that have room
            while let Some(node) = schedule.take_ready(plan) {
                let launched = self.launch(plan, &mut schedule, node).and_then(|(statement, done)| {
                    let shown = self.show_running(&statement);
                    // The run waits for a statement that it started, also when it can't show it
                    running.push(self.finish_statement(statement, done));
                    shown
                });
                if let Err(failure) = launched {
                    *self.stopped.borrow_mut() = Some(failure);
                }
                if self.stopping() {
                    break;
                }
            }
            if self.stopped.borrow().is_some() {
                break;
            }
            if std::mem::take(&mut yields) {
                self.host.cooperate().await;
            }
            let Some((statement, result)) = running.next().await else { break };
            let finished = schedule.finished_total;
            self.statement_ended(plan, &mut schedule, statement, result);
            yields =
                schedule.finished_total > finished && schedule.finished_total.is_multiple_of(EXECUTION_YIELD_INTERVAL);
        }
        if self.stopping() {
            // E.g. the workbook changed. The running statements are done before the files of the run are released, the
            // analyses of their results don't hold the run.
            if !running.is_empty() {
                self.log(
                    LogLevel::Info,
                    "Cancelling the running statements of the plan",
                    vec![detail("workbookId", self.workbook_id.clone()), detail("running", running.len().to_string())],
                );
            }
            self.cancel_running();
            while let Some((statement, result)) = running.next().await {
                self.statement_ended(plan, &mut schedule, statement, result);
            }
            // The scripts that started and didn't finish were stopped by the run
            for script in (0..self.files.len() as u32).filter(|script| self.script_runs(*script)) {
                self.report(script, ScriptEvent::Cancelled);
            }
            return Err(self.stopped.take().unwrap_or_else(RunFailure::cancelled));
        }
        if !schedule.ready.is_empty() {
            return Err(RunFailure::error("Execution plan has a cycle"));
        }
        self.show_outputs(plan, &schedule.outputs)?;
        // The scripts that failed fail the run once the others ran
        match self.script_failure.take() {
            Some(failure) => Err(failure),
            None => Ok(()),
        }
    }

    /// Mount what the statements scan: the attachments of the workbook and the stored results that the run reuses
    async fn mount_files(&self, plan: &RunningPlan) -> Result<(), RunFailure> {
        let graph = &plan.plan.graph;
        let materializations = graph.materializations.as_deref().unwrap_or_default();
        if self.host.mount_prefix().is_none()
            && materializations.iter().any(|m| m.node == NONE || !plan.skip.contains(&m.node))
        {
            return Err(RunFailure::error(
                "Scripts of other connections need the compute database to scan their results",
            ));
        }
        let attachments = nodes(graph).iter().enumerate().any(|(index, node)| {
            !plan.skip.contains(&(index as u32)) && node.attachments.as_ref().is_some_and(|a| !a.is_empty())
        });
        if attachments {
            if !self.host.mounts_attachments() {
                return Err(RunFailure::error("Scripts that read attachments need the compute database"));
            }
            self.emit(|state| state.step = Some(RunStep::MountingAttachments));
            self.host.mount_attachments().await.map_err(|error| RunFailure::from_host(&error))?;
        }
        self.log_plan(&plan.plan);
        let reused: Vec<&str> =
            materializations.iter().filter(|m| m.node == NONE).map(|m| m.path.as_deref().unwrap_or_default()).collect();
        if !reused.is_empty() {
            self.emit(|state| state.step = Some(RunStep::MountingResults));
        }
        for path in &reused {
            self.pin(path).await?;
        }
        if attachments || !reused.is_empty() {
            self.emit(|state| state.step = None);
        }
        Ok(())
    }

    /// The scripts whose last output isn't their last statement show the output again
    fn show_outputs(&self, plan: &RunningPlan, outputs: &[Option<QueryId>]) -> Result<(), RunFailure> {
        for (script, output) in outputs.iter().enumerate() {
            let Some(query_id) = output else { continue };
            let Some(output_node) = plan.output_nodes.get(script).copied().flatten() else { continue };
            let last = plan.nodes_of_script.get(script).and_then(|nodes| nodes.last()).copied();
            if last == Some(output_node) {
                continue;
            }
            let Some(key) = self.keys.get(script).copied() else { continue };
            self.change(|workbook| workbook.register_query(key, *query_id as u32))?;
            let visualization = plan.plan.visualizations.get(output_node).cloned().flatten();
            self.change(|workbook| workbook.set_execution_visualization(key, visualization))?;
        }
        Ok(())
    }

    /// Does the run stop, since it was cancelled or failed?
    fn stopping(&self) -> bool {
        self.cancelled.get() || self.stopped.borrow().is_some()
    }

    /// Start the statement of a node, returns it with the future of its end. A statement that can't start stops the run.
    fn launch(
        &self,
        plan: &RunningPlan,
        schedule: &mut Schedule,
        index: usize,
    ) -> Result<(RunningStatement, LocalFuture<Result<bool, QueryFailure>>), RunFailure> {
        self.validate(&plan.plan.graph, false)?;
        let Some(node) = nodes(&plan.plan.graph).get(index) else {
            return Err(RunFailure::error(format!("The plan has no statement {index}")));
        };
        let script = node.script;
        let statements = plan.nodes_of_script.get(script as usize).map(Vec::as_slice).unwrap_or_default();
        let position = statements.iter().position(|n| *n == index).unwrap_or(0);
        let output = plan.output_nodes.get(script as usize).copied().flatten() == Some(index);
        let visualization = plan.plan.visualizations.get(index).cloned().flatten();
        let connection_id = plan.connection_ids.get(node.connection as usize).cloned().unwrap_or_default();
        let materialization = materialization_path(&plan.plan.graph, node.materialization).map(str::to_string);
        let file = self.file(script);
        let statement_count = statements.len() as u32;
        self.emit(|state| {
            state.active_file_name = Some(file);
            state.active_statement_index = Some(position as u32 + 1);
            state.active_statement_count = Some(statement_count);
        });
        if let Some(launched) = schedule.launched.get_mut(index) {
            *launched = true;
        }
        if let Some(running) = schedule.running.get_mut(node.connection as usize) {
            *running += 1;
        }
        if !self.script_runs(script) {
            self.report(script, ScriptEvent::Started);
        }
        let Some(planned) = plan.plan.statements.get(index).cloned() else {
            return Err(RunFailure::error(format!("The plan has no statement {index}")));
        };
        let Some(script_key) = self.keys.get(script as usize).copied() else {
            return Err(RunFailure::error(format!("The run has no script {}", self.file(script))));
        };
        let trace = self.statement_trace(script)?;
        // The stored file that will hold the result of the script, also the one that its materialized result is written
        // to
        let result_file = plan.results.new_files.get(&script).filter(|_| node.script_result).cloned();
        // The query stores the result of the script, the run writes a materialized one itself
        let result = result_file.clone().filter(|_| materialization.is_none()).map(|name| ResultRequest::Store {
            workbook_id: self.workbook_id.clone(),
            script: self.file(script),
            name,
        });
        let stores = result.is_some();
        let request = StatementRequest {
            connection_id: connection_id.clone(),
            script_key,
            text: node.sql.clone().unwrap_or_default(),
            analyze_results: output,
            publish_results: output || materialization.is_some(),
            result,
            planned: planned.clone(),
            trace,
        };
        let analyzes = request.analyze_results;
        self.launched.set(true);
        let (query_id, done) = self.host.execute(request);
        let mut details = vec![
            detail("workbookId", self.workbook_id.clone()),
            detail("query", query_id.to_string()),
            detail("connectionId", connection_id),
        ];
        details.extend(planned.log_fields());
        details.push(detail("storesResult", stores.to_string()));
        details.extend(trace.log_fields());
        self.log(LogLevel::Info, "Running a planned statement", details);
        self.running.borrow_mut().insert(query_id);

        let statement = RunningStatement {
            index,
            script,
            script_key,
            query_id,
            trace,
            output,
            visualization,
            result_file,
            analyzes,
            materialization,
        };
        Ok((statement, done))
    }

    /// Show the query of a statement that started on its script, with the visualization of the last output
    fn show_running(&self, statement: &RunningStatement) -> Result<(), RunFailure> {
        let RunningStatement { script_key, query_id, output, visualization, .. } = statement;
        self.change(|workbook| workbook.register_query(*script_key, *query_id as u32))?;
        if *output {
            self.change(|workbook| workbook.set_execution_visualization(*script_key, visualization.clone()))?;
        }
        Ok(())
    }

    /// Wait for the end of a statement and write its materialized result. Returns whether it has a result.
    async fn finish_statement(
        &self,
        statement: RunningStatement,
        done: LocalFuture<Result<bool, QueryFailure>>,
    ) -> (RunningStatement, Result<bool, RunFailure>) {
        let result = match done.await {
            Ok(has_result) => {
                if has_result && statement.analyzes {
                    self.analyzes(statement.query_id);
                }
                // The statements that scan the result start once it is written
                match &statement.materialization {
                    Some(path) => self.write_materialization(&statement, path, has_result).await.map(|()| has_result),
                    None => Ok(has_result),
                }
            }
            Err(failure) => Err(RunFailure::from_statement(statement.query_id, failure)),
        };
        (statement, result)
    }

    /// Write the result of a statement to the file that other scripts scan. A failed or cancelled run writes no more
    /// files.
    async fn write_materialization(
        &self,
        statement: &RunningStatement,
        path: &str,
        has_result: bool,
    ) -> Result<(), RunFailure> {
        let RunningStatement { script, query_id, trace, .. } = statement;
        if let Some(failure) = self.stopped.borrow().clone() {
            return Err(failure);
        }
        self.check_cancelled()?;
        if !has_result {
            return Err(RunFailure::error(format!(
                "{} has no result that other scripts could read",
                self.file(*script)
            )));
        }
        self.pin(path).await?;
        let rows = self.host.mount_write(path, *query_id).await.map_err(|error| RunFailure::from_host(&error))?;
        let mut details = vec![
            detail("workbookId", self.workbook_id.clone()),
            detail("query", query_id.to_string()),
            detail("script", self.file(*script)),
            detail("path", path),
            detail("rows", rows.to_string()),
        ];
        details.extend(trace.log_fields());
        self.log(LogLevel::Info, "Wrote a materialized script result", details);
        Ok(())
    }

    /// A statement ended: release the nodes that follow it and register its result, or fail its script
    fn statement_ended(
        &self,
        plan: &RunningPlan,
        schedule: &mut Schedule,
        statement: RunningStatement,
        result: Result<bool, RunFailure>,
    ) {
        let RunningStatement { index, script, script_key, query_id, trace, output, visualization, result_file, .. } =
            statement;
        schedule.release(plan, index);
        let registered = match result {
            Ok(has_result) => {
                let mut registered = Ok(());
                if output {
                    registered =
                        self.change(|workbook| workbook.set_execution_visualization(script_key, visualization));
                    if registered.is_ok() && has_result {
                        registered = self.change(|workbook| {
                            workbook.register_script_result(script_key, query_id as u32, result_file)
                        });
                    }
                    if let Some(slot) = schedule.outputs.get_mut(script as usize) {
                        *slot = Some(query_id);
                    }
                }
                registered
            }
            Err(failure) => Err(failure),
        };
        self.running.borrow_mut().remove(&query_id);
        match registered {
            Ok(()) => {
                if self.cancelled.get() {
                    return;
                }
                self.emit(|state| state.completed_statements += 1);
                schedule.finished_total += 1;
                let Some(finished) = schedule.finished.get_mut(script as usize) else { return };
                *finished += 1;
                if Some(*finished) == plan.nodes_of_script.get(script as usize).map(Vec::len) {
                    let query_id = schedule.outputs.get(script as usize).copied().flatten();
                    self.report(script, ScriptEvent::Done { key: plan.done_key(script), query_id });
                }
            }
            Err(failure) => {
                // The failures of statements that the run cancelled are no failures of their scripts
                let stopping = self.stopping();
                let mut details =
                    vec![detail("workbookId", self.workbook_id.clone()), detail("query", query_id.to_string())];
                if let Some(connection) = nodes(&plan.plan.graph)
                    .get(index)
                    .and_then(|node| plan.connection_ids.get(node.connection as usize))
                {
                    details.push(detail("connectionId", connection.clone()));
                }
                if let Some(statement) = plan.plan.statements.get(index) {
                    details.extend(statement.log_fields());
                }
                details.push(detail("error", failure.message.clone()));
                details.extend(trace.log_fields());
                if stopping {
                    self.log(LogLevel::Info, "A planned statement stopped", details);
                } else {
                    // The script fails, the statements that follow it don't run, the others run on
                    self.log(LogLevel::Warn, "A planned statement failed", details);
                    self.block_followers(plan, schedule, index, script, &failure.message);
                    self.report(script, ScriptEvent::Failed { failure });
                }
            }
        }
    }

    /// A statement failed: the nodes that follow it and the other nodes of its script don't run, unless they started.
    /// The scripts of those nodes are blocked by the script of the statement.
    fn block_followers(&self, plan: &RunningPlan, schedule: &mut Schedule, index: usize, script: u32, message: &str) {
        let all = nodes(&plan.plan.graph);
        let mut pending: Vec<usize> = plan.successors.get(index).cloned().unwrap_or_default();
        pending.extend(plan.nodes_of_script.get(script as usize).into_iter().flatten().copied());
        let mut blocked: BTreeSet<u32> = BTreeSet::new();
        while let Some(node) = pending.pop() {
            let started = schedule.launched.get(node).copied().unwrap_or(true);
            if node == index || started || !schedule.blocked.insert(node) {
                continue;
            }
            pending.extend(plan.successors.get(node).into_iter().flatten().copied());
            if let Some(other) = all.get(node).map(|n| n.script).filter(|other| *other != script) {
                pending.extend(plan.nodes_of_script.get(other as usize).into_iter().flatten().copied());
                blocked.insert(other);
            }
        }
        schedule.ready.retain(|node| !schedule.blocked.contains(node));
        let by = self.file(script);
        for other in blocked {
            self.report(other, ScriptEvent::Blocked { by: by.clone(), message: message.to_string() });
        }
    }

    /// Log a plan before it runs: its statements and the materialized results
    fn log_plan(&self, plan: &Plan) {
        let graph = &plan.graph;
        let planned = graph.scripts.iter().flatten().filter(|script| script.planned).count();
        let materializations: Vec<String> = graph
            .materializations
            .iter()
            .flatten()
            .map(|m| {
                let source = if m.node == NONE { "cached".to_string() } else { format!("node {}", m.node) };
                format!("{}: {} -> {}", self.file(m.script), source, m.path.clone().unwrap_or_default())
            })
            .collect();
        let inlined: Vec<String> = plan
            .statements
            .iter()
            .filter(|s| !s.inlined.is_empty())
            .map(|s| format!("{} {} inlines {}", s.node, s.script, s.inlined.join(" ")))
            .collect();
        self.log(
            LogLevel::Info,
            "Running a plan of workbook scripts",
            vec![
                detail("workbookId", self.workbook_id.clone()),
                detail("run", run_name(self.target_file())),
                detail("scripts", planned.to_string()),
                detail("nodes", nodes(graph).len().to_string()),
                detail("edges", edges(graph).len().to_string()),
                detail("materializations", materializations.join(", ")),
                detail("inlined", inlined.join(", ")),
            ],
        );
    }
}

/// Do the scripts of a plan keep what their result keys derive from in a later plan? Every script that the first plan
/// planned keeps its text, and one that both plan keeps its signature, whether it can be cached and the scripts it
/// references.
fn same_keyed_scripts(first: &ExecutionGraphT, next: &ExecutionGraphT) -> bool {
    let (first, next) = (first.scripts.as_deref().unwrap_or_default(), next.scripts.as_deref().unwrap_or_default());
    first.len() == next.len()
        && first.iter().zip(next).filter(|(before, _)| before.planned).all(|(before, after)| {
            before.text_version == after.text_version
                && (!after.planned
                    || (before.signature == after.signature
                        && before.cacheable == after.cacheable
                        && before.referenced_scripts == after.referenced_scripts))
        })
}
