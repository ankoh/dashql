import * as core from '@akohn/dashql';

import type { ScriptData, ScriptDataMap, WorkbookDerived } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { readWorkbookInputType, type WorkbookInputType } from '@akohn/dashql/platform/workbook/workbook_inputs';

const StatementType = core.buffers.parser.StatementType;

/// What carries the data of a dataflow edge
export enum DataflowEdgeKind {
    /// A table parameter inlines the terminal query of the referenced script
    Inline = 'inline',
    /// A table parameter scans the materialized result of a script of another connection
    Scan = 'scan',
    /// A table parameter with errors
    Invalid = 'invalid',
    /// A statement reads or writes a relation that another statement created or wrote
    Table = 'table',
    /// A statement uses an input, a named scalar parameter
    Input = 'input',
    /// A statement reads a relation that the database of the connection of its script provides
    Connection = 'connection',
}

/// A statement of a script on the canvas
export interface DataflowStatement {
    statementId: number;
    statementType: core.buffers.parser.StatementType;
    /// The relation that the statement creates, writes or drops
    target: string | null;
    /// The text of the statement, in UTF-16 code units of the analyzed text
    from: number;
    to: number;
    /// The label of the statement row: the target, or the first line of the statement
    label: string;
}

/// A script on the canvas
export interface DataflowScript {
    scriptKey: number;
    fileName: string;
    connectionId: string;
    statements: DataflowStatement[];
    /// Are the statements those of the current text? A script that is being edited keeps its last statements.
    current: boolean;
}

/// An input of the workbook on the canvas, a named scalar parameter
export interface DataflowInput {
    name: string;
    type: WorkbookInputType;
}

/// A connection that a script of the workbook runs on, the source of the connection edges
export interface DataflowConnection {
    connectionId: string;
}

/// A node of the canvas: a script by its key, an input by its name, or a connection by its id
export type DataflowNode =
    | { scriptKey: number; input?: undefined; connection?: undefined }
    | { input: string; scriptKey?: undefined; connection?: undefined }
    | { connection: string; scriptKey?: undefined; input?: undefined };

/// The key of a node of the canvas, e.g. `script:3`, `input:min` or `connection:main`
export function dataflowNodeKey(node: DataflowNode): string {
    if (node.input != null) return `input:${node.input}`;
    if (node.connection != null) return `connection:${node.connection}`;
    return `script:${node.scriptKey}`;
}

/// The key of the route of an edge between the rows of two boxes, by the keys of their nodes
export function dataflowRouteKey(from: string, fromStatement: number, to: string, toStatement: number): string {
    return `${from}.${fromStatement}>${to}.${toStatement}`;
}

/// A statement of a script, the end of an edge
export interface DataflowPort {
    scriptKey: number;
    statementId: number;
}

/// The flow of data from a statement, an input or a connection to a statement
export interface DataflowEdge {
    /// A key that is unique within the graph
    key: string;
    /// The script, the input or the connection that the edge starts at
    source: DataflowNode;
    /// The statement of a script that the edge starts at, 0 for the one row of an input or a connection
    fromStatement: number;
    to: DataflowPort;
    kind: DataflowEdgeKind;
    /// The parameter name of a reference, the relation name of a table or a connection edge, the name of the input of
    /// an input edge
    name: string;
}

/// The dataflow of a workbook
export interface DataflowGraph {
    /// The scripts in workbook order
    scripts: DataflowScript[];
    /// The inputs in the order of their first use
    inputs: DataflowInput[];
    /// The connections of the scripts in the order of their first script
    connections: DataflowConnection[];
    edges: DataflowEdge[];
}

const EMPTY_GRAPH: DataflowGraph = { scripts: [], inputs: [], connections: [], edges: [] };
const NO_STATEMENTS: DataflowStatement[] = [];

/// The short name of a statement type, e.g. `CREATE` of `CREATE_TABLE_AS`
export function statementTypeLabel(type: core.buffers.parser.StatementType): string {
    switch (type) {
        case StatementType.SELECT: return 'SELECT';
        case StatementType.INSERT: return 'INSERT';
        case StatementType.DELETE: return 'DELETE';
        case StatementType.CREATE_TABLE:
        case StatementType.CREATE_TABLE_AS:
        case StatementType.CREATE_VIEW:
        case StatementType.SELECT_INTO:
            return 'CREATE';
        case StatementType.DROP_TABLE:
        case StatementType.DROP_VIEW:
            return 'DROP';
        default: {
            const name = StatementType[type] ?? 'SQL';
            return name.split('_')[0];
        }
    }
}

/// The label of a statement row
function statementLabel(text: string, target: string | null): string {
    if (target != null && target.length > 0) return target;
    const line = text.split('\n').map(l => l.trim()).find(l => l.length > 0) ?? '';
    return line;
}

/// The edge kind of a core edge
function edgeKind(kind: core.buffers.execution.DataflowEdgeKind): DataflowEdgeKind {
    switch (kind) {
        case core.buffers.execution.DataflowEdgeKind.INLINE_REFERENCE: return DataflowEdgeKind.Inline;
        case core.buffers.execution.DataflowEdgeKind.SCAN_REFERENCE: return DataflowEdgeKind.Scan;
        case core.buffers.execution.DataflowEdgeKind.INVALID_REFERENCE: return DataflowEdgeKind.Invalid;
        case core.buffers.execution.DataflowEdgeKind.INPUT: return DataflowEdgeKind.Input;
        case core.buffers.execution.DataflowEdgeKind.CONNECTION: return DataflowEdgeKind.Connection;
        default: return DataflowEdgeKind.Table;
    }
}

/// The key of an edge: the key of its route, its kind and its name
function edgeKey(source: DataflowNode, fromStatement: number, to: DataflowPort, kind: DataflowEdgeKind, name: string): string {
    return `${dataflowRouteKey(dataflowNodeKey(source), fromStatement, dataflowNodeKey({ scriptKey: to.scriptKey }), to.statementId)}:${kind}:${name}`;
}

/// The graph of the dataflow that the runtime derived from the scripts of a workbook. A script without a current
/// analysis has no statements and no edges.
function computeDataflowGraph(derived: WorkbookDerived, scriptMap: ScriptDataMap): DataflowGraph {
    const scripts = derived.scriptKeys.map(key => scriptMap[key]).filter((script): script is ScriptData => script != null);
    if (scripts.length === 0 || scripts.length !== derived.scriptKeys.length) return EMPTY_GRAPH;
    const dataflow = derived.dataflow;
    const out: DataflowScript[] = scripts.map((script, index) => {
        const derived = dataflow.scripts[index];
        const analyzed = derived?.analyzed ?? false;
        const text = analyzed ? script.scriptSession.getText() : '';
        const statements = !analyzed ? NO_STATEMENTS : derived.statements.map((statement, statementId) => {
            const from = statement.textSpan?.offset ?? 0;
            const to = from + (statement.textSpan?.length ?? 0);
            const target = statement.target != null ? String(statement.target) : null;
            return {
                statementId,
                statementType: statement.statementType,
                target,
                from,
                to,
                label: statementLabel(text.slice(from, to), target),
            };
        });
        return {
            scriptKey: script.scriptKey,
            fileName: script.fileName,
            connectionId: script.connectionId,
            statements,
            current: analyzed,
        };
    });
    const inputs: DataflowInput[] = dataflow.inputs.map(input => ({
        name: String(input.name ?? ''),
        type: readWorkbookInputType(input.sqlType, input.typeSource),
    }));
    const connections: DataflowConnection[] = (dataflow.connections ?? []).map(connection => ({
        connectionId: String(connection.connectionId ?? ''),
    }));
    const edges: DataflowEdge[] = dataflow.edges.flatMap(edge => {
        // The canvas draws no attachments yet
        if (edge.kind === core.buffers.execution.DataflowEdgeKind.ATTACHMENT) return [];
        const kind = edgeKind(edge.kind);
        const toScript = scripts[edge.toScript];
        // The `from_script` of an input or a connection edge is the index of the input or the connection
        let source: DataflowNode | null;
        if (kind === DataflowEdgeKind.Input) {
            const input = inputs[edge.fromScript];
            source = input != null ? { input: input.name } : null;
        } else if (kind === DataflowEdgeKind.Connection) {
            const connection = connections[edge.fromScript];
            source = connection != null ? { connection: connection.connectionId } : null;
        } else {
            const fromScript = scripts[edge.fromScript];
            source = fromScript != null ? { scriptKey: fromScript.scriptKey } : null;
        }
        if (toScript == null || source == null) return [];
        const fromStatement = source.scriptKey != null ? edge.fromStatement : 0;
        const to = { scriptKey: toScript.scriptKey, statementId: edge.toStatement };
        const name = String(edge.name ?? '');
        return [{ key: edgeKey(source, fromStatement, to, kind, name), source, fromStatement, to, kind, name }];
    });
    return { scripts: out, inputs, connections, edges };
}

function sameStatements(l: DataflowStatement[], r: DataflowStatement[]): boolean {
    return l.length === r.length && l.every((s, i) => {
        const o = r[i];
        return s.statementType === o.statementType && s.target === o.target && s.from === o.from && s.to === o.to && s.label === o.label;
    });
}

function sameScript(l: DataflowScript, r: DataflowScript): boolean {
    return l.scriptKey === r.scriptKey && l.fileName === r.fileName && l.connectionId === r.connectionId
        && l.current === r.current && sameStatements(l.statements, r.statements);
}

/// Merge a new graph into the previous one. A script without a current analysis keeps its last statements and the
/// edges that start or end at it, as long as the other end still exists, until it is analyzed again. Scripts and
/// edges that did not change keep their identity, as does the graph if nothing changed.
export function mergeDataflowGraph(previous: DataflowGraph | null, next: DataflowGraph): DataflowGraph {
    if (previous == null) return next;
    const before = new Map(previous.scripts.map(s => [s.scriptKey, s]));
    const scripts = next.scripts.map(script => {
        const last = before.get(script.scriptKey);
        if (last == null) return script;
        const merged = !script.current && last.statements.length > 0
            ? { ...script, statements: last.statements, current: false }
            : script;
        return sameScript(merged, last) ? last : merged;
    });
    const stale = new Set(scripts.filter(s => !s.current && s.statements.length > 0).map(s => s.scriptKey));
    const present = new Map(scripts.map(s => [s.scriptKey, s]));
    const exists = (port: DataflowPort) => (present.get(port.scriptKey)?.statements.length ?? 0) > port.statementId;
    const edgesBefore = new Map(previous.edges.map(e => [e.key, e]));
    const edges: DataflowEdge[] = next.edges.map(e => edgesBefore.get(e.key) ?? e);
    const keys = new Set(edges.map(e => e.key));
    for (const edge of previous.edges) {
        if (keys.has(edge.key)) continue;
        const fromScript = edge.source.scriptKey;
        const fromExists = fromScript == null || exists({ scriptKey: fromScript, statementId: edge.fromStatement });
        if (((fromScript != null && stale.has(fromScript)) || stale.has(edge.to.scriptKey)) && fromExists && exists(edge.to)) {
            edges.push(edge);
            keys.add(edge.key);
        }
    }
    // The inputs and the connections of a script that is being edited stay with its edges
    const inputsBefore = new Map(previous.inputs.map(i => [i.name, i]));
    const inputs: DataflowInput[] = next.inputs.map(input => {
        const last = inputsBefore.get(input.name);
        return last != null && JSON.stringify(last) === JSON.stringify(input) ? last : input;
    });
    const connectionsBefore = new Map(previous.connections.map(c => [c.connectionId, c]));
    const connections: DataflowConnection[] = next.connections.map(c => connectionsBefore.get(c.connectionId) ?? c);
    const sources = new Set([...inputs.map(i => dataflowNodeKey({ input: i.name })), ...connections.map(c => dataflowNodeKey({ connection: c.connectionId }))]);
    for (const { source } of edges) {
        const key = dataflowNodeKey(source);
        if (source.scriptKey != null || sources.has(key)) continue;
        sources.add(key);
        const lastInput = source.input != null ? inputsBefore.get(source.input) : undefined;
        if (lastInput != null) inputs.push(lastInput);
        const lastConnection = source.connection != null ? connectionsBefore.get(source.connection) : undefined;
        if (lastConnection != null) connections.push(lastConnection);
    }
    const unchanged = scripts.length === previous.scripts.length && scripts.every((s, i) => s === previous.scripts[i])
        && inputs.length === previous.inputs.length && inputs.every((input, i) => input === previous.inputs[i])
        && connections.length === previous.connections.length && connections.every((c, i) => c === previous.connections[i])
        && edges.length === previous.edges.length && edges.every(e => edgesBefore.get(e.key) === e);
    return unchanged ? previous : { scripts, inputs, connections, edges };
}

/// The dataflow of the scripts of a workbook from the derived view of the runtime, merged into the previous graph,
/// see `mergeDataflowGraph` for what stays
export function deriveDataflowGraph(previous: DataflowGraph | null, derived: WorkbookDerived | null, scripts: ScriptDataMap): DataflowGraph {
    if (derived == null) return previous ?? EMPTY_GRAPH;
    try {
        return mergeDataflowGraph(previous, computeDataflowGraph(derived, scripts));
    } catch (e) {
        console.warn('cannot derive the dataflow of the workbook', e);
        return previous ?? EMPTY_GRAPH;
    }
}
