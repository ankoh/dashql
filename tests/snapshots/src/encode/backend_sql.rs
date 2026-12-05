//! The backend SQL snapshot encoder: the SQL text that each statement of a run hands to its connection.
//!
//! A case is a workbook of the runtime with its connections (dialect, kind, capabilities and catalog) and its scripts.
//! The values of `inputs` are applied like the controls of the app apply them: the literal of the value
//! (`SqlLiteral::from_value` with the type of the input), written into the scripts that use the input
//! (`WorkbookAction::SetWorkbookInput`), then a run of the change of the inputs. A case without inputs is a run of the
//! workbook. The run is `workbook_run::start_run` on a host that records every statement request and ends it at once
//! with a result, so the snapshot holds the text that a connection receives, in the order the run hands it over.

use super::Map;
use crate::ryml::Node;
use dashql_buffers::analyzer::AnalyzerErrorSeverity;
use dashql_buffers::editor::EditorOffsetUnit;
use dashql_buffers::formatting::FormattingDialect;
use dashql_core::capabilities::Capabilities;
use dashql_core::catalog::CatalogLayer;
use dashql_core::script::Script;
use dashql_core::sql_literal::SqlLiteral;
use dashql_core_runtime::executor::QueryId;
use dashql_core_runtime::host::{Host, HostError, LocalTask, LogLevel};
use dashql_core_runtime::planner::session_inputs::{collect_session_inputs, InputTypeSource};
use dashql_core_runtime::settings::RuntimeSettings;
use dashql_core_runtime::workbook::{
    new_catalog, ScriptConnection, ScriptConnectionProfile, Workbook, WorkbookAction, WorkbookEffect,
};
use dashql_core_runtime::workbook_run::{
    start_run, PlanRun, RetainedFile, RunHost, RunOptions, RunState, ScriptEvent, StatementFailure, StatementHandle,
    StatementRequest,
};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::task::{Context, Wake, Waker};
use yaml_rust2::Yaml;

/// The directory that the host of the snapshots mounts materialized results in
pub const BACKEND_SQL_MOUNT_PREFIX: &str = "/mnt/external/dashql-run-test";

/// A connection of a case
pub struct FixtureConnection {
    /// The connection id, scripts name it
    pub name: String,
    /// Does the connection speak Trino? Hyper otherwise, `dialect: trino`.
    pub trino: bool,
    /// Is the connection the embedded Hyper, which scans the results of scripts of other connections? `local: true`
    pub local: bool,
    /// The capabilities the host offers, all without the key
    pub capabilities: Capabilities,
    /// The catalog script of the connection
    pub catalog: Option<String>,
}

/// A script of a case
pub struct FixtureScript {
    /// The name, `foo` is `foo.sql`
    pub name: String,
    /// The connection, the first one if absent
    pub connection: Option<String>,
    /// The text
    pub input: String,
}

/// The value that a control sets for an input
pub struct FixtureInput {
    pub name: String,
    pub value: String,
}

/// A case: connections, scripts and the values of inputs
pub struct Fixture {
    /// The connections, one LOCAL Hyper connection `hyper` with the top-level `catalog` and `capabilities` if absent
    pub connections: Vec<FixtureConnection>,
    pub scripts: Vec<FixtureScript>,
    /// The values of the inputs, a run of their change. A run of the workbook if empty.
    pub inputs: Vec<FixtureInput>,
}

impl Fixture {
    /// Read a case of a snapshot file
    pub fn from_yaml(case: &Yaml) -> Self {
        let text = |node: &Yaml| node.as_str().unwrap_or("").to_string();
        let catalog = |node: &Yaml| node["catalog"].as_str().map(crate::trim_input);
        let capabilities = |node: &Yaml| crate::capabilities_of(node).unwrap_or(Capabilities::ALL);
        let mut connections: Vec<FixtureConnection> = case["connections"]
            .as_vec()
            .into_iter()
            .flatten()
            .map(|c| FixtureConnection {
                name: text(&c["name"]),
                trino: c["dialect"].as_str() == Some("trino"),
                local: c["local"].as_bool().unwrap_or(false),
                capabilities: capabilities(c),
                catalog: catalog(c),
            })
            .collect();
        if connections.is_empty() {
            connections.push(FixtureConnection {
                name: "hyper".into(),
                trino: false,
                local: true,
                capabilities: capabilities(case),
                catalog: catalog(case),
            });
        }
        let scripts = case["scripts"]
            .as_vec()
            .into_iter()
            .flatten()
            .map(|s| FixtureScript {
                name: text(&s["name"]),
                connection: s["connection"].as_str().map(str::to_string),
                input: crate::trim_input(&text(&s["input"])),
            })
            .collect();
        let value = |node: &Yaml| match node {
            Yaml::Integer(i) => i.to_string(),
            Yaml::Real(r) => r.clone(),
            Yaml::Boolean(b) => b.to_string(),
            node => text(node),
        };
        let inputs = case["inputs"]
            .as_vec()
            .into_iter()
            .flatten()
            .map(|i| FixtureInput { name: text(&i["name"]), value: value(&i["value"]) })
            .collect();
        Self { connections, scripts, inputs }
    }
}

// The host of the run

/// The tasks of a run on one thread, polled when they were woken
#[derive(Default)]
struct Executor {
    tasks: RefCell<HashMap<u64, LocalTask>>,
    queue: Arc<Mutex<VecDeque<u64>>>,
    next_id: Cell<u64>,
}

struct TaskWaker {
    id: u64,
    queue: Arc<Mutex<VecDeque<u64>>>,
}

impl Wake for TaskWaker {
    fn wake(self: Arc<Self>) {
        if let Ok(mut queue) = self.queue.lock() {
            queue.push_back(self.id);
        }
    }
}

impl Executor {
    fn spawn(&self, task: LocalTask) {
        let id = self.next_id.get();
        self.next_id.set(id + 1);
        self.tasks.borrow_mut().insert(id, task);
        if let Ok(mut queue) = self.queue.lock() {
            queue.push_back(id);
        }
    }

    /// Poll the tasks until none can make progress
    fn run_until_stalled(&self) {
        loop {
            let Some(id) = self.queue.lock().ok().and_then(|mut queue| queue.pop_front()) else { return };
            let Some(mut task) = self.tasks.borrow_mut().remove(&id) else { continue };
            let waker = Waker::from(Arc::new(TaskWaker { id, queue: self.queue.clone() }));
            if task.as_mut().poll(&mut Context::from_waker(&waker)).is_pending() {
                self.tasks.borrow_mut().insert(id, task);
            }
        }
    }
}

/// A host whose statements end at once with a result. It keeps no stored results and mounts the materialized results
/// below `BACKEND_SQL_MOUNT_PREFIX`.
#[derive(Default)]
struct RecordingHost {
    executor: Executor,
    /// The statements in the order of the run
    statements: RefCell<Vec<StatementRequest>>,
    /// The events of the scripts that didn't run: the file and what happened
    events: RefCell<Vec<(String, String)>>,
    next_query: Cell<QueryId>,
    next_file: Cell<u32>,
}

impl Host for RecordingHost {
    fn now(&self) -> f64 {
        1000.0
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

impl RunHost for RecordingHost {
    fn execute(&self, request: StatementRequest) -> Result<StatementHandle, StatementFailure> {
        let query_id = self.next_query.get() + 1;
        self.next_query.set(query_id);
        let has_result = request.publish_results;
        self.statements.borrow_mut().push(request);
        Ok(StatementHandle { query_id, done: Box::pin(std::future::ready(Ok(has_result))) })
    }
    fn cancel(&self, _connection_id: &str, _query_id: QueryId) -> impl Future<Output = ()> + 'static {
        std::future::ready(())
    }
    fn can_run(&self, _connection_id: &str) -> bool {
        true
    }
    fn max_concurrent_queries(&self, _connection_id: &str) -> usize {
        1
    }
    fn prepares_connections(&self) -> bool {
        false
    }
    fn prepare_connection(&self, _connection_id: &str) -> impl Future<Output = Result<(), HostError>> + 'static {
        std::future::ready(Ok(()))
    }
    fn has_results(&self) -> bool {
        false
    }
    fn result_retain(&self, _script: &str) -> impl Future<Output = Result<Option<RetainedFile>, HostError>> + 'static {
        std::future::ready(Ok(None))
    }
    fn result_release(&self, _file: u64) -> impl Future<Output = ()> + 'static {
        std::future::ready(())
    }
    fn mount_prefix(&self) -> Option<String> {
        Some(BACKEND_SQL_MOUNT_PREFIX.to_string())
    }
    fn mount_file_name(&self, _result: Option<(&str, &str)>) -> String {
        self.next_file.set(self.next_file.get() + 1);
        format!("t{}.parquet", self.next_file.get())
    }
    fn mount_pin(&self, _path: &str) -> impl Future<Output = Result<u64, HostError>> + 'static {
        std::future::ready(Ok(0))
    }
    fn mount_write(&self, _path: &str, _query_id: QueryId) -> impl Future<Output = Result<u64, HostError>> + 'static {
        std::future::ready(Ok(1))
    }
    fn mount_remove(&self, _name: &str) -> impl Future<Output = ()> + 'static {
        std::future::ready(())
    }
    fn mounts_attachments(&self) -> bool {
        false
    }
    fn mount_attachments(&self) -> impl Future<Output = Result<(), HostError>> + 'static {
        std::future::ready(Ok(()))
    }
    fn workbook_live(&self) -> bool {
        true
    }
    fn workbook_changed(&self, _effects: Vec<WorkbookEffect>, _analyzed: bool) {}
    fn state(&self, _state: &RunState) {}
    fn script_event(&self, file: &str, event: &ScriptEvent) {
        let what = match event {
            ScriptEvent::Skipped { reason } => format!("skipped: {reason}"),
            ScriptEvent::Failed { failure } => format!("failed: {}", failure.message),
            ScriptEvent::Blocked { by, message } => format!("blocked by {by}: {message}"),
            ScriptEvent::Cancelled => "cancelled".to_string(),
            _ => return,
        };
        self.events.borrow_mut().push((file.to_string(), what));
    }
    fn cooperate(&self) -> impl Future<Output = ()> + 'static {
        std::future::ready(())
    }
}

// The case

/// A connection of the runtime with the catalog of a case
fn connection(fixture: &FixtureConnection) -> Result<Rc<ScriptConnection>, String> {
    let mut catalog = new_catalog();
    catalog.set_capabilities(fixture.capabilities);
    if let Some(text) = &fixture.catalog {
        let mut script = Script::new(&catalog);
        script.replace_text(text);
        script.scan();
        script.parse();
        script.analyze(&catalog, false).map_err(|e| e.message)?;
        let analyzed = script.analyzed.clone().ok_or("the catalog of a case doesn't analyze")?;
        if analyzed.errors.iter().any(|e| e.severity == AnalyzerErrorSeverity::ERROR) {
            return Err(format!("the catalog of {} has errors", fixture.name));
        }
        catalog.load_script(analyzed, CatalogLayer::CONNECTION).map_err(|e| e.message)?;
    }
    let profile = ScriptConnectionProfile {
        dialect: if fixture.trino { FormattingDialect::TRINO } else { FormattingDialect::HYPER },
        local: fixture.local,
        params: None,
        default_database: String::new(),
        default_schema: String::new(),
    };
    Ok(Rc::new(ScriptConnection::new(&fixture.name, Rc::new(RefCell::new(catalog)), profile)))
}

/// Apply the values of the inputs like the controls: the literal of the value with the type of the input, written into
/// the scripts that use it. Returns the literal or the error of every value and the inputs that changed.
fn apply_inputs(workbook: &mut Workbook, inputs: &[FixtureInput]) -> Result<(Vec<Node>, Vec<String>), String> {
    let mut encoded = Vec::new();
    let mut changed = Vec::new();
    for input in inputs {
        // The inputs as the derived view of the workbook collects them, with the values written so far
        workbook.analyze_outdated_scripts();
        let sessions: Vec<_> = workbook.scripts().iter().map(|s| s.session().clone()).collect();
        let borrowed: Vec<_> = sessions.iter().map(|s| s.borrow()).collect();
        let scripts: Vec<&Script> = borrowed.iter().map(|s| s.script()).collect();
        let collected = collect_session_inputs(&scripts);
        drop(scripts);
        drop(borrowed);
        let Some(found) = collected.get(&input.name) else {
            return Err(format!("the scripts of the case have no input :{}", input.name));
        };
        let known = found.type_source != InputTypeSource::None;
        let mut m = Map::new();
        m.plain("name", &input.name);
        m.quoted("value", &input.value);
        match SqlLiteral::from_value(&input.value, known.then_some(&found.sql_type)) {
            Ok(literal) => {
                let literal = literal.to_hyper();
                m.quoted("literal", &literal);
                let mut keys: Vec<_> = Vec::new();
                for consumer in &found.consumers {
                    let key = workbook.scripts().get(consumer.script as usize).map(|s| s.key());
                    if let Some(key) = key.filter(|key| !keys.contains(key)) {
                        keys.push(key);
                    }
                }
                workbook
                    .apply(WorkbookAction::SetWorkbookInput { name: input.name.clone(), literal, keys })
                    .map_err(|e| e.message)?;
                if !changed.contains(&input.name) {
                    changed.push(input.name.clone());
                }
            }
            // The control marks the value and writes nothing
            Err(error) => {
                m.quoted("error", &error);
            }
        }
        encoded.push(m.into_node());
    }
    Ok((encoded, changed))
}

/// The SQL of a statement as block literal, double-quoted if a line ends with whitespace, which a block literal loses
fn sql_node(text: &str) -> Node {
    if text.is_empty() || text.lines().any(|line| line.ends_with([' ', '\t'])) || text.ends_with('\n') {
        Node::dquo(text)
    } else {
        Node::literal(format!("{text}\n"))
    }
}

/// Run a case and encode what the connections received
pub fn encode_backend_sql_fixture(fixture: &Fixture) -> Result<Node, String> {
    let mut connections = Vec::new();
    for c in &fixture.connections {
        connections.push(connection(c)?);
    }
    let mut workbook = Workbook::new("workbook", None, None, EditorOffsetUnit::UTF16_CODE_UNITS);
    for script in &fixture.scripts {
        let connection = match &script.connection {
            None => connections.first(),
            Some(name) => connections.iter().find(|c| &c.connection_id == name),
        }
        .ok_or_else(|| format!("unknown connection of {}", script.name))?;
        workbook
            .add_stored_script(&format!("{}.sql", script.name), &script.input, connection.clone(), None)
            .map_err(|e| e.message)?;
    }
    let (inputs, changed) = apply_inputs(&mut workbook, &fixture.inputs)?;

    // The run
    let workbook = Rc::new(RefCell::new(workbook));
    let host = Rc::new(RecordingHost::default());
    let options = RunOptions {
        run: PlanRun::Workbook,
        targets: None,
        inputs: (!fixture.inputs.is_empty()).then_some(changed),
        refresh: false,
        local: false,
        reports_state: false,
        analyze: true,
    };
    let (_handle, run) = start_run(host.clone(), workbook.clone(), options);
    let result = Rc::new(RefCell::new(None));
    let slot = result.clone();
    host.executor.spawn(Box::pin(async move {
        *slot.borrow_mut() = Some(run.await);
    }));
    host.executor.run_until_stalled();
    let result = result.borrow_mut().take().ok_or("the run didn't end")?;

    let mut out = Map::new();
    if !inputs.is_empty() {
        out.insert("inputs", Node::seq(inputs));
    }
    let several = fixture.connections.len() > 1;
    let statements = host
        .statements
        .borrow()
        .iter()
        .map(|request| {
            let planned = &request.planned;
            let mut m = Map::new();
            m.plain("script", &planned.script);
            m.plain("statement", &format!("{}/{}", planned.statement, planned.statements));
            if several {
                m.plain("connection", &request.connection_id);
            }
            m.insert("sql", sql_node(&request.text));
            if planned.result {
                m.boolean("result", true);
                let workbook = workbook.borrow();
                let visualization = workbook.script_by_file(&planned.script).and_then(|s| s.visualization());
                if let Some(renderer) = visualization.and_then(|v| v.visualization.renderer.as_deref()) {
                    m.plain("visualization", renderer);
                }
            }
            if !planned.inlined.is_empty() {
                m.insert("inlines", Node::flow_seq(planned.inlined.iter().map(|s| super::plain(s)).collect()));
            }
            if let Some(path) = &planned.materializes {
                m.plain("materializes", path);
            }
            m.into_node()
        })
        .collect();
    out.insert("statements", Node::seq(statements));
    let events: Vec<Node> = host
        .events
        .borrow()
        .iter()
        .map(|(file, what)| {
            let mut m = Map::new();
            m.plain("script", file);
            m.quoted("event", what);
            m.into_flow_node()
        })
        .collect();
    if !events.is_empty() {
        out.insert("events", Node::seq(events));
    }
    if let Some(failure) = &result.failure {
        out.quoted("failure", &failure.message);
    }
    // The diagnostics of the analyses of the scripts, the editors show them
    let mut diagnostics = Vec::new();
    for script in workbook.borrow().scripts() {
        let session = script.session().borrow();
        let Some(analyzed) = session.script().analyzed.as_ref() else { continue };
        for error in &analyzed.errors {
            let mut m = Map::new();
            m.plain("script", script.file_name());
            m.plain("severity", error.severity.variant_name().unwrap_or(""));
            m.quoted("message", &error.message);
            diagnostics.push(m.into_flow_node());
        }
    }
    if !diagnostics.is_empty() {
        out.insert("diagnostics", Node::seq(diagnostics));
    }
    Ok(out.into_node())
}

/// Run a case of a snapshot file and encode the result
pub fn encode_fixture(case: &Yaml) -> Result<Yaml, String> {
    encode_backend_sql_fixture(&Fixture::from_yaml(case)).map(|node| node.to_yaml())
}
