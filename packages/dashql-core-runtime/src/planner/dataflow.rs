//! The dataflow of a session: which statements read the data that other statements produce.
//!
//! The dataflow view draws every script as a box of its statements and the flow of data between the
//! statements as edges. The dataflow is a projection of a tolerant plan of the session (`PlanScope::Tolerant`),
//! so relations and script references are resolved exactly like a run resolves them:
//!
//! - A table parameter `:foo` reads the result of the terminal query of `foo.sql`, inlined within one connection
//!   or scanned as materialized result on the LOCAL connection. Invalid references are edges too, as long as their
//!   name finds a script, the editor reports their errors.
//! - A statement reads or writes a relation after another statement created or wrote it: the planner edges
//!   `READ_AFTER_WRITE`, `WRITE_AFTER_WRITE` and `DDL` of a relation whose source statement wrote it. A drop
//!   reads no data. A statement that reads a relation only through the query of an inlined script reads it through
//!   that script, the edge into the statement is left out.
//!
//! - A statement uses an input, a named scalar parameter `:min` (`session_inputs`). The inputs are nodes of their own,
//!   an input edge starts at the input and ends at every statement that uses it.
//! - A statement scans an attachment of the session with a table parameter `:sales`. The attachments are nodes of
//!   their own, an attachment edge starts at the attachment and ends at the statement of the parameter.
//! - A statement reads a relation that no statement of the session wrote before: the database of the connection of its
//!   script provides it. The connections of the scripts are nodes of their own, a connection edge starts at the
//!   connection and ends at the statement. A read only through the query of an inlined script reads through that
//!   script, like a relation edge. A statement that gets no data from anywhere else computes it on its connection and
//!   has a connection edge without a name.
//!
//! The planner edges that only order statements (`WRITE_AFTER_READ`, `BARRIER`, `SEQUENCE`) and the edges of
//! materializations, which the references stand for, are no dataflow.

use crate::planner::script_references::ReferenceKind;
use crate::planner::session_inputs::SessionInput;
use crate::planner::{has_manual_tag, plan, PlanScope, Prepared, SessionPlanRequest};
use dashql_buffers::execution::{
    ExecutionGraphAccessMode as Mode, ExecutionGraphEdgeReason as Reason, ExecutionGraphNodeT, ExecutionGraphT,
};
use dashql_buffers::parser::StatementType;
use dashql_parser::span::TextSpan;
use std::collections::{BTreeMap, BTreeSet};

const NONE: u32 = u32::MAX;

/// What carries the data of an edge
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum DataflowEdgeKind {
    /// A table parameter inlines the terminal query of the referenced script
    InlineReference,
    /// A table parameter scans the materialized result of the referenced script
    ScanReference,
    /// A table parameter with errors
    InvalidReference,
    /// A statement reads or writes a relation that another statement created or wrote
    Table,
    /// A statement uses an input, the script of the source port is the index of the input
    Input,
    /// A statement scans an attachment, the script of the source port is the index of the attachment
    Attachment,
    /// A statement reads a relation that the database of the connection provides, or computes its data on the
    /// connection without another source; the script of the source port is the index of the connection
    Connection,
}

/// A connection that a script of the session runs on
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DataflowConnection {
    /// The index of the connection in the request
    pub connection: u32,
    /// The connection id of the host
    pub id: String,
}

/// An attachment of the session
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DataflowAttachment {
    /// The name of the table parameter, `sales` for `sales.parquet`
    pub name: String,
    /// The file name
    pub file: String,
}

/// A statement of a script
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DataflowStatement {
    /// The statement type
    pub statement_type: StatementType,
    /// The relation that the statement creates, writes or drops
    pub target: Option<String>,
    /// The text of the statement, in UTF-8 bytes
    pub text_span: TextSpan,
}

/// A script of the session
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DataflowScript {
    /// Was the script planned? A script without a current analysis is not, its statements and the edges that start
    /// or end at it are unknown.
    pub analyzed: bool,
    /// The text version of the analysis
    pub text_version: u64,
    /// The statements in script order
    pub statements: Vec<DataflowStatement>,
    /// Does the script run only on request, its `@manual` tag?
    pub manual: bool,
}

/// An end of an edge: a statement of a script
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct DataflowPort {
    /// The script index
    pub script: u32,
    /// The statement id
    pub statement: u32,
}

/// The flow of data from one statement to another
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct DataflowEdge {
    /// The statement that produces the data
    pub from: DataflowPort,
    /// The statement that reads the data
    pub to: DataflowPort,
    /// What carries the data
    pub kind: DataflowEdgeKind,
    /// The parameter name of a reference, the relation name of a table edge
    pub name: String,
}

/// The dataflow of a session
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Dataflow {
    /// The scripts in session order
    pub scripts: Vec<DataflowScript>,
    /// The inputs in the order of their first use
    pub inputs: Vec<SessionInput>,
    /// The attachments of the request, the sources of the attachment edges
    pub attachments: Vec<DataflowAttachment>,
    /// The connections of the scripts in the order of their first script, the sources of the connection edges. The
    /// connection that a plan adds for the materialized results is none unless a script runs on it.
    pub connections: Vec<DataflowConnection>,
    /// The edges, sorted and without duplicates
    pub edges: Vec<DataflowEdge>,
}

/// A relation that a node accesses: an entity or an unresolved reference
type Relation = (u32, u32);

fn relation_of(entity: u32, unresolved: u32) -> Option<Relation> {
    (entity != NONE || unresolved != NONE).then_some((entity, unresolved))
}

/// The name of a relation of the graph
fn relation_name(graph: &ExecutionGraphT, (entity, unresolved): Relation) -> String {
    let name = if entity != NONE {
        graph.entities.as_ref().and_then(|e| e.get(entity as usize)).and_then(|e| e.name.clone())
    } else {
        graph.unresolved_references.as_ref().and_then(|r| r.get(unresolved as usize)).and_then(|r| r.name.clone())
    };
    name.unwrap_or_default()
}

/// The qualified name of a relation of the graph, with the defaults of its connection for the parts that it leaves out.
/// A table that a script creates as `orders` and the table `hyper.public.orders` of the catalog, e.g. once the script
/// ran, are two entities of one relation, like the timelines of the planner see them.
fn relation_qualified_name(
    graph: &ExecutionGraphT,
    request: &SessionPlanRequest,
    (entity, unresolved): Relation,
) -> Option<(String, String, String)> {
    let (database, schema, name, connection) = if entity != NONE {
        let entity = graph.entities.as_ref()?.get(entity as usize)?;
        (&entity.database_name, &entity.schema_name, &entity.name, entity.connection)
    } else {
        let reference = graph.unresolved_references.as_ref()?.get(unresolved as usize)?;
        (&reference.database_name, &reference.schema_name, &reference.name, reference.connection)
    };
    let defaults = request.connections.get(connection as usize);
    let part = |value: &Option<String>, default: Option<&str>| match value.as_deref().filter(|v| !v.is_empty()) {
        Some(value) => value.to_string(),
        None => default.unwrap_or_default().to_string(),
    };
    Some((
        part(database, defaults.map(|c| c.default_database)),
        part(schema, defaults.map(|c| c.default_schema)),
        part(name, None),
    ))
}

/// The relations that a node writes or creates
fn writes(node: &ExecutionGraphNodeT) -> impl Iterator<Item = Relation> + '_ {
    node.accesses
        .iter()
        .flatten()
        .filter(|a| a.mode != Mode::READ)
        .filter_map(|a| relation_of(a.entity, a.unresolved_reference))
}

/// Derive the dataflow of the scripts of a session. Ignores the scope and the materializations of the request.
pub fn derive_session_dataflow(request: &SessionPlanRequest) -> Dataflow {
    crate::perf_marks::measure("planner:dataflow", || derive_dataflow(request))
}

/// See `derive_session_dataflow`
fn derive_dataflow(request: &SessionPlanRequest) -> Dataflow {
    let tolerant = SessionPlanRequest { scope: PlanScope::Tolerant, materialized: &[], ..*request };
    let plan = plan(&tolerant);
    let graph = &plan.graph;
    let empty = Vec::new();
    let nodes = graph.nodes.as_ref().unwrap_or(&empty);
    let port = |node: &ExecutionGraphNodeT| DataflowPort { script: node.script, statement: node.statement_id };
    let node_of: BTreeMap<(u32, u32), u32> =
        nodes.iter().enumerate().map(|(i, n)| ((n.script, n.statement_id), i as u32)).collect();

    // The statements, from the nodes of the plan
    let mut scripts: Vec<DataflowScript> = vec![DataflowScript::default(); request.scripts.len()];
    for (node, &text_span) in nodes.iter().zip(&plan.spans) {
        let Some(script) = scripts.get_mut(node.script as usize) else { continue };
        script.analyzed = true;
        script.statements.push(DataflowStatement {
            statement_type: node.statement_type,
            target: writes(node).next().map(|r| relation_name(graph, r)),
            text_span,
        });
    }
    for (script, input) in scripts.iter_mut().zip(request.scripts) {
        let input = input.script;
        // A script without statements has no nodes, it is planned if its analysis is current
        if !script.analyzed {
            script.analyzed = Prepared::lenient(input).is_some_and(|p| p.parsed.statements.is_empty());
        }
        if script.analyzed {
            script.text_version = input.analyzed.as_ref().map_or(0, |a| a.parsed.scanned.text_version);
            script.manual = has_manual_tag(input);
        }
    }

    let mut edges: BTreeSet<DataflowEdge> = BTreeSet::new();
    // The terminal node of a script: the node of its last statement, or the one node of a script that does not parse
    let terminal_of = |script: u32| -> Option<u32> {
        let meta = graph.scripts.as_ref()?.get(script as usize)?;
        node_of.get(&(script, meta.terminal_statement_id)).or_else(|| node_of.get(&(script, 0))).copied()
    };

    // Script references and attachments
    for reference in graph.references.iter().flatten() {
        if reference.attachment != NONE {
            let Some(to) = nodes.get(reference.node as usize) else { continue };
            edges.insert(DataflowEdge {
                from: DataflowPort { script: reference.attachment, statement: 0 },
                to: port(to),
                kind: DataflowEdgeKind::Attachment,
                name: reference.parameter.clone().unwrap_or_default(),
            });
            continue;
        }
        let from = terminal_of(reference.script).and_then(|from| nodes.get(from as usize));
        let (Some(from), Some(to)) = (from, nodes.get(reference.node as usize)) else { continue };
        // A scan of a script that runs later is an error of the plan, the reference is invalid
        let scanned = graph.materializations.as_ref().and_then(|m| m.get(reference.materialization as usize));
        let kind = match scanned {
            Some(m) if m.node != NONE && m.node >= reference.node => DataflowEdgeKind::InvalidReference,
            Some(_) => DataflowEdgeKind::ScanReference,
            None => DataflowEdgeKind::InlineReference,
        };
        edges.insert(DataflowEdge {
            from: port(from),
            to: port(to),
            kind,
            name: reference.parameter.clone().unwrap_or_default(),
        });
    }
    for consumer in 0..request.scripts.len() as u32 {
        for reference in plan.references.of(consumer).iter().filter(|r| r.kind == ReferenceKind::Invalid) {
            let Some(from) = reference.producer.and_then(terminal_of).and_then(|from| nodes.get(from as usize)) else {
                continue;
            };
            if !node_of.contains_key(&(consumer, reference.statement_id)) {
                continue;
            }
            edges.insert(DataflowEdge {
                from: port(from),
                to: DataflowPort { script: consumer, statement: reference.statement_id },
                kind: DataflowEdgeKind::InvalidReference,
                name: reference.name.clone(),
            });
        }
    }

    // Relations: the edges whose source wrote the relation
    let mut table_edges: BTreeMap<(u32, Relation), BTreeSet<u32>> = BTreeMap::new();
    for e in graph.edges.iter().flatten() {
        if !matches!(e.reason, Reason::READ_AFTER_WRITE | Reason::WRITE_AFTER_WRITE | Reason::DDL) {
            continue;
        }
        let Some(relation) = relation_of(e.entity, e.unresolved_reference) else { continue };
        let (Some(from), Some(to)) = (nodes.get(e.from as usize), nodes.get(e.to as usize)) else { continue };
        // A drop neither produces nor reads data
        let drop = |node: &ExecutionGraphNodeT| {
            matches!(node.statement_type, StatementType::DROP_TABLE | StatementType::DROP_VIEW)
        };
        // The source writes the relation: the same entity, or one of the same qualified name
        let name = relation_qualified_name(graph, request, relation);
        let wrote = writes(from)
            .any(|r| r == relation || (name.is_some() && relation_qualified_name(graph, request, r) == name));
        if !wrote || drop(from) || drop(to) {
            continue;
        }
        table_edges.entry((e.from, relation)).or_default().insert(e.to);
    }
    for (&(from, relation), targets) in &table_edges {
        for &to in targets {
            // A read only through the query of an inlined script flows through that script
            let (Some(from_node), Some(node)) = (nodes.get(from as usize), nodes.get(to as usize)) else { continue };
            let through_inlined = node
                .inlined_scripts
                .iter()
                .flatten()
                .filter_map(|&script| terminal_of(script))
                .any(|terminal| terminal != to && targets.contains(&terminal));
            if through_inlined && plan.inherited.contains(&(to, relation.0, relation.1)) {
                continue;
            }
            edges.insert(DataflowEdge {
                from: port(from_node),
                to: port(node),
                kind: DataflowEdgeKind::Table,
                name: relation_name(graph, relation),
            });
        }
    }

    // Inputs
    for (i, input) in plan.inputs.inputs.iter().enumerate() {
        for consumer in input.consumers.iter().filter(|c| node_of.contains_key(&(c.script, c.statement))) {
            edges.insert(DataflowEdge {
                from: DataflowPort { script: i as u32, statement: 0 },
                to: DataflowPort { script: consumer.script, statement: consumer.statement },
                kind: DataflowEdgeKind::Input,
                name: input.name.to_string(),
            });
        }
    }

    // Connections: the reads of relations that no statement wrote before
    let mut connections: Vec<DataflowConnection> = Vec::new();
    let mut connection_of_script: Vec<u32> = Vec::with_capacity(request.scripts.len());
    for script in request.scripts {
        let index = match connections.iter().position(|c| c.connection == script.connection) {
            Some(index) => index,
            None => {
                let id = request.connections.get(script.connection as usize).map_or("", |c| c.id);
                connections.push(DataflowConnection { connection: script.connection, id: id.to_string() });
                connections.len() - 1
            }
        };
        connection_of_script.push(index as u32);
    }
    let mut written: BTreeSet<(u32, Relation)> = BTreeSet::new();
    for e in graph.edges.iter().flatten() {
        if matches!(e.reason, Reason::READ_AFTER_WRITE | Reason::DDL) {
            if let Some(relation) = relation_of(e.entity, e.unresolved_reference) {
                written.insert((e.to, relation));
            }
        }
    }
    for (i, node) in nodes.iter().enumerate() {
        let Some(&connection) = connection_of_script.get(node.script as usize) else { continue };
        for access in node.accesses.iter().flatten().filter(|a| a.mode == Mode::READ) {
            let Some(relation) = relation_of(access.entity, access.unresolved_reference) else { continue };
            if written.contains(&(i as u32, relation)) || plan.inherited.contains(&(i as u32, relation.0, relation.1)) {
                continue;
            }
            edges.insert(DataflowEdge {
                from: DataflowPort { script: connection, statement: 0 },
                to: port(node),
                kind: DataflowEdgeKind::Connection,
                name: relation_name(graph, relation),
            });
        }
    }
    // A statement that gets no data from a script, an attachment or a relation computes it on its connection, e.g. of
    // a table function or of constants. An input is a parameter, no data. A drop neither produces nor reads data.
    let fed: BTreeSet<DataflowPort> =
        edges.iter().filter(|e| e.kind != DataflowEdgeKind::Input).map(|e| e.to).collect();
    for node in nodes {
        let drop = matches!(node.statement_type, StatementType::DROP_TABLE | StatementType::DROP_VIEW);
        let Some(&connection) = connection_of_script.get(node.script as usize) else { continue };
        if drop || fed.contains(&port(node)) {
            continue;
        }
        edges.insert(DataflowEdge {
            from: DataflowPort { script: connection, statement: 0 },
            to: port(node),
            kind: DataflowEdgeKind::Connection,
            name: String::new(),
        });
    }

    let attachments = request
        .attachments
        .iter()
        .map(|a| DataflowAttachment { name: a.name.to_string(), file: a.file.to_string() })
        .collect();
    Dataflow { scripts, inputs: plan.inputs.inputs, attachments, connections, edges: edges.into_iter().collect() }
}
