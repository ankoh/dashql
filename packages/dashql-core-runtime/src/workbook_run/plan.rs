//! What a run reads from a plan: the statements with where they come from, the errors of an invalid plan, the scripts
//! that the scripts of a plan follow, the nodes that a run leaves out and the visualizations of the outputs. The result
//! keys are `result_key`. Pure functions on an `ExecutionGraphT`, the run in `engine` decides with them.

use std::collections::{BTreeMap, BTreeSet};

use dashql_buffers::execution::{CompiledVisualizationT, ExecutionGraphEdgeT, ExecutionGraphNodeT, ExecutionGraphT};
use serde_json::Value;

use crate::planner::dataflow::{Dataflow, DataflowEdgeKind};

/// The absent index of the graph
pub const NONE: u32 = u32::MAX;

/// The nodes of a graph
pub fn nodes(graph: &ExecutionGraphT) -> &[ExecutionGraphNodeT] {
    graph.nodes.as_deref().unwrap_or_default()
}

/// The edges of a graph
pub fn edges(graph: &ExecutionGraphT) -> &[ExecutionGraphEdgeT] {
    graph.edges.as_deref().unwrap_or_default()
}

/// The path of a materialization, empty if it is unknown
pub(super) fn materialization_path(graph: &ExecutionGraphT, index: u32) -> Option<&str> {
    graph.materializations.as_ref()?.get(index as usize)?.path.as_deref()
}

/// The file of a script, `script <index>` for an unknown one
pub(super) fn file_of(files: &[String], index: u32) -> String {
    files.get(index as usize).cloned().unwrap_or_else(|| format!("script {index}"))
}

/// The run of a plan: of the whole workbook or of a target script
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PlanRun {
    /// A run of the workbook, of every script or of the scripts that a change of inputs affects
    Workbook,
    /// A run of a script, the file of the target
    Script(String),
}

impl PlanRun {
    /// The run as the log names it
    pub fn name(&self) -> String {
        match self {
            PlanRun::Workbook => "workbook".to_string(),
            PlanRun::Script(target) => format!("script {target}"),
        }
    }
}

/// A scan of a materialized result by a statement
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StatementScan {
    /// The file of the scanned script
    pub script: String,
    /// The path of the file of the result
    pub path: String,
    /// Does the host provide the file of an earlier run?
    pub cached: bool,
}

/// Where a statement of a plan comes from
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedStatement {
    /// The run of the plan
    pub run: PlanRun,
    /// The node of the plan
    pub node: u32,
    /// The file of the script of the statement
    pub script: String,
    /// The statement among the statements of the script in the plan, from 1
    pub statement: u32,
    /// The statements of the script in the plan
    pub statements: u32,
    /// The type of the statement, e.g. SELECT
    pub statement_type: String,
    /// Is the statement the result of its script?
    pub result: bool,
    /// Is the statement the cached result of its script? The executor reads the file instead of running it.
    pub cached: bool,
    /// The scripts whose queries the statement inlines
    pub inlined: Vec<String>,
    /// The materialized results that the statement scans
    pub scans: Vec<StatementScan>,
    /// The file that the result of the statement is written to
    pub materializes: Option<String>,
    /// The nodes the statement runs after, with the reasons
    pub after: Vec<(u32, String)>,
}

impl PlannedStatement {
    /// The title in the query history, e.g. `bar.sql 2/3 · inlines foo.sql`
    pub fn title(&self) -> String {
        let mut parts = vec![format!("{} {}/{}", self.script, self.statement, self.statements)];
        if self.cached {
            parts.push("stored result".to_string());
        }
        if !self.inlined.is_empty() {
            parts.push(format!("inlines {}", self.inlined.join(", ")));
        }
        if !self.scans.is_empty() {
            let scans: Vec<String> = self
                .scans
                .iter()
                .map(|scan| if scan.cached { format!("{} (stored)", scan.script) } else { scan.script.clone() })
                .collect();
            parts.push(format!("scans {}", scans.join(", ")));
        }
        if self.materializes.is_some() {
            parts.push("materialized".to_string());
        }
        parts.join(" · ")
    }

    /// The description in the query history
    pub fn description(&self) -> String {
        let mut first = format!("{} {} of {} of {}", self.statement_type, self.statement, self.statements, self.script);
        if self.result {
            first.push_str(", the result of the script");
        }
        match &self.run {
            PlanRun::Workbook => first.push_str(", run of the workbook"),
            PlanRun::Script(target) => first.push_str(&format!(", run of {target}")),
        }
        let mut parts = vec![first];
        if self.cached {
            parts.push("reads the stored result of the script".to_string());
        }
        if !self.inlined.is_empty() {
            parts.push(format!("inlines the queries of {}", self.inlined.join(", ")));
        }
        for scan in &self.scans {
            parts.push(format!(
                "scans the {} result of {} at {}",
                if scan.cached { "cached" } else { "materialized" },
                scan.script,
                scan.path
            ));
        }
        if let Some(path) = &self.materializes {
            parts.push(format!("writes its result to {path}"));
        }
        if !self.after.is_empty() {
            let after: Vec<String> =
                self.after.iter().map(|(node, reason)| format!("node {node} ({reason})")).collect();
            parts.push(format!("runs after {}", after.join(", ")));
        }
        parts.join("; ")
    }

    /// Who issued the statement, the history shows it
    pub fn issuer(&self) -> String {
        match &self.run {
            PlanRun::Workbook => "Workbook run".to_string(),
            PlanRun::Script(target) => format!("Run of {target}"),
        }
    }

    /// The fields of the log messages of the statement
    pub fn log_fields(&self) -> Vec<(String, String)> {
        let scans: Vec<String> = self
            .scans
            .iter()
            .map(|scan| format!("{}{}: {}", scan.script, if scan.cached { " (cached)" } else { "" }, scan.path))
            .collect();
        let after: Vec<String> = self.after.iter().map(|(node, reason)| format!("{node} {reason}")).collect();
        vec![
            ("run".to_string(), self.run.name()),
            ("node".to_string(), self.node.to_string()),
            ("script".to_string(), self.script.clone()),
            ("statement".to_string(), format!("{}/{}", self.statement, self.statements)),
            ("statementType".to_string(), self.statement_type.clone()),
            ("result".to_string(), self.result.to_string()),
            ("cached".to_string(), self.cached.to_string()),
            ("inlined".to_string(), self.inlined.join(", ")),
            ("scans".to_string(), scans.join(", ")),
            ("materializes".to_string(), self.materializes.clone().unwrap_or_default()),
            ("after".to_string(), after.join(", ")),
        ]
    }
}

/// Where the statements of a plan come from, one per node
pub fn planned_statements(graph: &ExecutionGraphT, files: &[String], run: &PlanRun) -> Vec<PlannedStatement> {
    let nodes = nodes(graph);
    let mut statements_of: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
    for (index, node) in nodes.iter().enumerate() {
        statements_of.entry(node.script).or_default().push(index as u32);
    }
    let mut after: Vec<Vec<(u32, String)>> = vec![Vec::new(); nodes.len()];
    for edge in edges(graph) {
        let reason = edge.reason.variant_name().map(str::to_string).unwrap_or_else(|| edge.reason.0.to_string());
        if let Some(list) = after.get_mut(edge.to as usize) {
            if !list.iter().any(|(node, r)| *node == edge.from && *r == reason) {
                list.push((edge.from, reason));
            }
        }
    }
    let materializations = graph.materializations.as_deref().unwrap_or_default();
    nodes
        .iter()
        .enumerate()
        .map(|(index, node)| {
            let statements = statements_of.get(&node.script).map(Vec::as_slice).unwrap_or_default();
            let position = statements.iter().position(|n| *n as usize == index).unwrap_or(0);
            let scans = node
                .inputs
                .iter()
                .flatten()
                .filter_map(|m| materializations.get(*m as usize))
                .map(|m| StatementScan {
                    script: file_of(files, m.script),
                    path: m.path.clone().unwrap_or_default(),
                    cached: m.node == NONE,
                })
                .collect();
            PlannedStatement {
                run: run.clone(),
                node: index as u32,
                script: file_of(files, node.script),
                statement: position as u32 + 1,
                statements: statements.len() as u32,
                statement_type: node
                    .statement_type
                    .variant_name()
                    .map(str::to_string)
                    .unwrap_or_else(|| node.statement_type.0.to_string()),
                result: node.script_result,
                cached: false,
                inlined: node.inlined_scripts.iter().flatten().map(|script| file_of(files, *script)).collect(),
                scans,
                materializes: (node.materialization != NONE)
                    .then(|| materialization_path(graph, node.materialization).unwrap_or_default().to_string()),
                after: after.get(index).cloned().unwrap_or_default(),
            }
        })
        .collect()
}

/// The errors of an invalid plan, e.g. `bar.sql: unknown script or attachment :foo`
pub fn describe_plan_errors(graph: &ExecutionGraphT, files: &[String]) -> String {
    let diagnostics = graph.diagnostics.as_deref().unwrap_or_default();
    let errors: Vec<_> = diagnostics.iter().filter(|d| d.error).collect();
    let shown: Vec<_> = if errors.is_empty() { diagnostics.iter().collect() } else { errors };
    let messages: Vec<String> = shown
        .iter()
        .map(|diagnostic| {
            let message = diagnostic.message.clone().unwrap_or_default();
            let file = (diagnostic.script != NONE).then(|| files.get(diagnostic.script as usize)).flatten();
            match file {
                Some(file) if !message.starts_with(file.as_str()) => format!("{file}: {message}"),
                _ => message,
            }
        })
        .collect();
    let joined = messages.join("; ");
    if joined.is_empty() {
        "Invalid workbook execution plan".to_string()
    } else {
        joined
    }
}

/// The scripts whose nodes the nodes of a script follow, by script index. Edges go from earlier to later scripts.
pub fn script_follows(graph: &ExecutionGraphT, scripts: usize) -> Vec<BTreeSet<u32>> {
    let nodes = nodes(graph);
    let mut follows = vec![BTreeSet::new(); scripts];
    for edge in edges(graph) {
        let (Some(from), Some(to)) = (nodes.get(edge.from as usize), nodes.get(edge.to as usize)) else { continue };
        if from.script != to.script {
            if let Some(set) = follows.get_mut(to.script as usize) {
                set.insert(from.script);
            }
        }
    }
    follows
}

/// The nodes of a plan that don't run: the nodes of the connections that can't run, the nodes of the scripts that are
/// held back and the nodes that follow them. A script runs completely or not at all, so a skipped node skips the other
/// nodes of its script too.
pub fn skipped_nodes(
    graph: &ExecutionGraphT,
    connection_ids: &[String],
    held: &BTreeSet<u32>,
    can_run: impl Fn(&str) -> bool,
) -> BTreeSet<u32> {
    let nodes = nodes(graph);
    let mut successors: Vec<Vec<u32>> = vec![Vec::new(); nodes.len()];
    for edge in edges(graph) {
        if let Some(list) = successors.get_mut(edge.from as usize) {
            list.push(edge.to);
        }
    }
    let mut nodes_of_script: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
    for (index, node) in nodes.iter().enumerate() {
        nodes_of_script.entry(node.script).or_default().push(index as u32);
    }
    let mut pending: Vec<u32> = nodes
        .iter()
        .enumerate()
        .filter(|(_, node)| {
            held.contains(&node.script) || !connection_ids.get(node.connection as usize).is_some_and(|id| can_run(id))
        })
        .map(|(index, _)| index as u32)
        .collect();
    let mut skip = BTreeSet::new();
    while let Some(index) = pending.pop() {
        if !skip.insert(index) {
            continue;
        }
        pending.extend(successors.get(index as usize).into_iter().flatten().copied());
        if let Some(node) = nodes.get(index as usize) {
            pending.extend(nodes_of_script.get(&node.script).into_iter().flatten().copied());
        }
    }
    skip
}

/// The scripts that a change of inputs runs: the scripts that use one of the inputs and every script downstream of
/// them, by the references and relation edges of the dataflow. A script that runs only on request (`@manual`) is left
/// out, the scripts downstream of it are not. Indexes the scripts of the dataflow.
pub fn affected_scripts(dataflow: &Dataflow, inputs: &[String]) -> Vec<u32> {
    let mut affected = BTreeSet::new();
    let mut pending = Vec::new();
    for edge in &dataflow.edges {
        if edge.kind != DataflowEdgeKind::Input {
            continue;
        }
        let Some(input) = dataflow.inputs.get(edge.from.script as usize) else { continue };
        if !inputs.iter().any(|name| name.as_str() == &*input.name) {
            continue;
        }
        if affected.insert(edge.to.script) {
            pending.push(edge.to.script);
        }
    }
    while let Some(script) = pending.pop() {
        for edge in &dataflow.edges {
            // The source of an input, an attachment or a connection edge is no script
            let carries = matches!(
                edge.kind,
                DataflowEdgeKind::InlineReference | DataflowEdgeKind::ScanReference | DataflowEdgeKind::Table
            );
            if !carries || edge.from.script != script {
                continue;
            }
            if affected.insert(edge.to.script) {
                pending.push(edge.to.script);
            }
        }
    }
    affected.into_iter().filter(|script| !dataflow.scripts.get(*script as usize).is_some_and(|s| s.manual)).collect()
}

/// The scripts that a run of target scripts runs: the targets and, upstream of them, the scripts that create or write
/// the relations they read, by the relation edges of the dataflow. The plan of the targets brings the queries of the
/// scripts that they reference, the walk goes through these references to the relations that their queries read. A
/// script that runs only on request (`@manual`) is held back unless it is a target. Its statements don't run, so the
/// walk goes on through it only along the relation that led to it: a relation edge starts at the latest writer of the
/// relation, the scripts before it created or wrote the relation. Indexes the scripts of the dataflow, in feed order.
pub fn required_scripts(dataflow: &Dataflow, targets: &[u32]) -> Vec<u32> {
    let mut required: BTreeSet<u32> = targets.iter().copied().collect();
    // A script whose statements run or whose queries a plan brings is walked along all its edges (`None`), a held
    // back script only along a relation
    let mut pending: Vec<(u32, Option<&str>)> = targets.iter().map(|&target| (target, None)).collect();
    let mut visited: BTreeSet<(u32, Option<&str>)> = pending.iter().copied().collect();
    while let Some((script, relation)) = pending.pop() {
        for edge in &dataflow.edges {
            let source = edge.from.script;
            if edge.to.script != script || source == script {
                continue;
            }
            // The source of an input, an attachment or a connection edge is no script, an invalid reference reads
            // nothing
            let table = match edge.kind {
                DataflowEdgeKind::Table => true,
                DataflowEdgeKind::InlineReference | DataflowEdgeKind::ScanReference => false,
                _ => continue,
            };
            if relation.is_some_and(|relation| !table || edge.name != relation) {
                continue;
            }
            let manual = dataflow.scripts.get(source as usize).is_some_and(|s| s.manual);
            let next = if table && manual { Some(edge.name.as_str()) } else { None };
            if table && !manual {
                required.insert(source);
            }
            if visited.insert((source, next)) {
                pending.push((source, next));
            }
        }
    }
    required.into_iter().collect()
}

/// Can the views show a visualization? A Markdown visualization needs its document, a Vega-Lite one a spec that is
/// JSON, a KPI card its spec, a table nothing.
pub fn visualization_is_valid(visualization: &CompiledVisualizationT) -> bool {
    match visualization.renderer.as_deref() {
        Some("markdown") => visualization.markdown_spec.as_ref().is_some_and(|spec| spec.document.is_some()),
        Some("vegalite") => visualization
            .vegalite_spec
            .as_deref()
            .is_some_and(|spec| !spec.is_empty() && serde_json::from_str::<Value>(spec).is_ok()),
        Some("kpi") => visualization.kpi_spec.is_some(),
        Some("table") => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::planner::dataflow::{DataflowEdge, DataflowPort, DataflowScript};
    use crate::planner::session_inputs::{InputTypeSource, SessionInput};
    use dashql_core::analyzer::{SqlType, SqlTypeKind};

    fn edge(from: u32, to: u32, kind: DataflowEdgeKind) -> DataflowEdge {
        DataflowEdge {
            from: DataflowPort { script: from, statement: 0 },
            to: DataflowPort { script: to, statement: 0 },
            kind,
            name: String::new(),
        }
    }

    fn input(name: &str) -> SessionInput {
        SessionInput {
            name: name.into(),
            sql_type: SqlType::scalar(SqlTypeKind::Text),
            type_source: InputTypeSource::None,
            literal: None,
            consumers: Vec::new(),
            warnings: Vec::new(),
        }
    }

    #[test]
    fn affected_scripts_follow_the_references_and_tables_downstream_of_the_inputs() {
        let dataflow = Dataflow {
            scripts: vec![DataflowScript::default(); 5],
            inputs: vec![input("min"), input("region")],
            attachments: Vec::new(),
            connections: Vec::new(),
            edges: vec![
                edge(0, 1, DataflowEdgeKind::Input),
                edge(1, 2, DataflowEdgeKind::InlineReference),
                edge(2, 4, DataflowEdgeKind::Table),
                edge(1, 3, DataflowEdgeKind::Input),
                edge(0, 0, DataflowEdgeKind::InvalidReference),
                // The source of an attachment edge is an attachment, the attachment 1 is no script
                edge(1, 0, DataflowEdgeKind::Attachment),
                // The source of a connection edge is a connection, the connection 1 is no script
                edge(1, 0, DataflowEdgeKind::Connection),
            ],
        };
        let names = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        assert_eq!(affected_scripts(&dataflow, &names(&["min"])), vec![1, 2, 4]);
        assert_eq!(affected_scripts(&dataflow, &names(&["region"])), vec![3]);
        assert_eq!(affected_scripts(&dataflow, &names(&["min", "region"])), vec![1, 2, 3, 4]);
        assert!(affected_scripts(&dataflow, &names(&["nope"])).is_empty());
    }

    #[test]
    fn required_scripts_follow_the_tables_upstream_of_the_targets_and_through_their_references() {
        let dataflow = Dataflow {
            scripts: vec![DataflowScript::default(); 7],
            inputs: vec![input("min")],
            attachments: Vec::new(),
            connections: Vec::new(),
            edges: vec![
                // 0 creates a table that 1 reads, 2 references 1, 3 reads a table that 2 writes
                edge(0, 1, DataflowEdgeKind::Table),
                edge(1, 2, DataflowEdgeKind::InlineReference),
                edge(2, 3, DataflowEdgeKind::Table),
                // 4 scans the result of 5, which reads a table of 6
                edge(6, 5, DataflowEdgeKind::Table),
                edge(5, 4, DataflowEdgeKind::ScanReference),
                // Neither an input, an attachment nor an invalid reference is a script that runs
                edge(0, 3, DataflowEdgeKind::Input),
                edge(0, 2, DataflowEdgeKind::Attachment),
                edge(4, 3, DataflowEdgeKind::InvalidReference),
                // A statement that reads a table of its own script
                edge(3, 3, DataflowEdgeKind::Table),
            ],
        };
        // The target alone, nothing runs before it
        assert_eq!(required_scripts(&dataflow, &[0]), vec![0]);
        // The plan inlines the query of 1, the table that the query reads comes from 0
        assert_eq!(required_scripts(&dataflow, &[2]), vec![0, 2]);
        assert_eq!(required_scripts(&dataflow, &[3]), vec![0, 2, 3]);
        assert_eq!(required_scripts(&dataflow, &[4]), vec![4, 6]);
        // Every script as a target needs nothing else
        assert_eq!(required_scripts(&dataflow, &[0, 1, 2, 3, 4, 5, 6]), vec![0, 1, 2, 3, 4, 5, 6]);
    }

    #[test]
    fn required_scripts_hold_back_scripts_that_run_on_request() {
        let mut scripts = vec![DataflowScript::default(); 4];
        scripts[1].manual = true;
        scripts[3].manual = true;
        let dataflow = Dataflow {
            scripts,
            inputs: Vec::new(),
            attachments: Vec::new(),
            connections: Vec::new(),
            edges: vec![
                edge(0, 1, DataflowEdgeKind::Table),
                edge(1, 2, DataflowEdgeKind::Table),
                edge(0, 3, DataflowEdgeKind::Table),
            ],
        };
        // 1 runs on request and stays back, 0 created the table that 1 writes into and 2 reads
        assert_eq!(required_scripts(&dataflow, &[2]), vec![0, 2]);
        // A target that runs on request runs, with what it needs
        assert_eq!(required_scripts(&dataflow, &[3]), vec![0, 3]);
    }

    #[test]
    fn required_scripts_follow_a_held_back_script_only_along_the_relation_that_led_to_it() {
        // 0 creates big, 1 creates t, 2 runs on request and inserts big into t, 3 reads t
        let mut scripts = vec![DataflowScript::default(); 4];
        scripts[2].manual = true;
        let table =
            |from, to, name: &str| DataflowEdge { name: name.into(), ..edge(from, to, DataflowEdgeKind::Table) };
        let dataflow = Dataflow {
            scripts,
            inputs: Vec::new(),
            attachments: Vec::new(),
            connections: Vec::new(),
            edges: vec![table(0, 2, "big"), table(1, 2, "t"), table(2, 3, "t")],
        };
        // 2 stays back, so nothing that runs reads big
        assert_eq!(required_scripts(&dataflow, &[3]), vec![1, 3]);
        // As a target 2 runs, with both relations it reads and writes
        assert_eq!(required_scripts(&dataflow, &[2, 3]), vec![0, 1, 2, 3]);
    }

    #[test]
    fn affected_scripts_leave_out_scripts_that_run_on_request() {
        let mut scripts = vec![DataflowScript::default(); 3];
        scripts[1].manual = true;
        let dataflow = Dataflow {
            scripts,
            inputs: vec![input("min")],
            attachments: Vec::new(),
            connections: Vec::new(),
            edges: vec![edge(0, 1, DataflowEdgeKind::Input), edge(1, 2, DataflowEdgeKind::ScanReference)],
        };
        assert_eq!(affected_scripts(&dataflow, &["min".to_string()]), vec![2]);
    }
}
