// What the tools of the agent share: the call, the page that answers it, and how a call names scripts and connections
import * as core from '@akohn/dashql';

import { ConnectionHealth, connectorInfoOf, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { scriptDisplayName } from '@akohn/dashql/platform/workbook/script_types';
import type { ScriptData, WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import type { WorkbookResultFiles } from '@akohn/dashql/platform/workbook/workbook_result_files';
import type { Logger } from '@akohn/dashql/platform/logger/logger';
import { runScriptsOf } from '@akohn/dashql/runtime/workbook_run_report';
import type { Runtime } from '@akohn/dashql/runtime';

import { agentConnections, type AgentConnection } from '../agent_connections.js';
import type { AgentDiagnostic } from '../agent_output.js';

/// The exit codes of the command line tool
export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/// A call of a command of the agent
export interface AgentCall {
    workbookId: string;
    command: string;
    args: Record<string, unknown>;
    input: string | null;
}

/// Where the feed follows the agent to: the text of a script it edits or the results of a script it runs
export type AgentFollowTarget = 'script' | 'result';

/// What the commands need of the page, the tests pass their own
export interface AgentToolHost {
    runtime: Runtime;
    /// The stored results of the workbooks, null without them
    results: WorkbookResultFiles | null;
    /// May the agent use a connection on a workbook?
    isConnectionAllowed: (workbook: WorkbookScripts, connectionId: string) => boolean;
    /// Write a file of a call into the folder of the agent, resolves with its path relative to the folder
    writeFile: (workbookId: string, kind: 'chart' | 'result', name: string, data: Uint8Array) => Promise<string>;
    /// The agent edited or created a script of a workbook
    onEdited: (workbookId: string, fileName: string) => void;
    /// Follow the agent to a script of a workbook
    onFollow: (workbookId: string, scriptKey: number, target: AgentFollowTarget) => void;
    logger: Logger;
}

/// The answer of a call: text for stdout and stderr, the exit code ends it
export interface AgentReplyStream {
    out: (text: string) => void;
    err: (text: string) => void;
}

/// How the page answers a command of `dashql`
export interface AgentToolHandler {
    /// The name of the command
    name: string;
    /// What a call does, in one line for the steps of the turn
    describe: (args: Record<string, unknown>) => string;
    /// Answer a call: the text goes to `reply`, returns the exit code
    run: (host: AgentToolHost, call: AgentCall, reply: AgentReplyStream, signal: AbortSignal) => number | Promise<number>;
}

/// A failure of a command with its exit code
export class ToolError extends Error {
    constructor(readonly code: number, message: string) {
        super(message);
    }
}

export function fail(message: string): never {
    throw new ToolError(EXIT_FAILED, message);
}

export function usage(message: string): never {
    throw new ToolError(EXIT_USAGE, message);
}

export function stringArg(args: Record<string, unknown>, name: string): string {
    const value = args[name];
    if (typeof value !== 'string' || value.length === 0) usage(`missing ${name}`);
    return value;
}

export function optionalString(args: Record<string, unknown>, name: string): string | null {
    const value = args[name];
    if (value == null) return null;
    if (typeof value !== 'string' || value.length === 0) usage(`invalid ${name}`);
    return value;
}

export function integerArg(args: Record<string, unknown>, name: string, fallback: number, min: number, max: number): number {
    const value = args[name];
    if (value == null) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) usage(`${name} takes a number from ${min} to ${max}`);
    return value;
}

/// The workbook of a call
export function workbookOf(runtime: Runtime, workbookId: string): WorkbookScripts {
    const workbook = runtime.store.get('workbook', workbookId);
    if (workbook == null) fail('DashQL has no such workbook open, the user may have deleted it');
    return workbook;
}

/// The names of the scripts of a workbook, for a message
export function scriptNames(workbook: WorkbookScripts): string {
    return workbook.scriptOrder.map(scriptDisplayName).join(', ') || 'none';
}

/// A script of a workbook by the name that the agent gave it, `orders`, `Orders.sql` or `scripts/orders.sql`: the core
/// resolves the name as it does for `run`
export function scriptOf(runtime: Runtime, workbook: WorkbookScripts, name: string): ScriptData {
    const { selected, unknown } = runScriptsOf(runtime.core, workbook, [name]);
    const ref = selected.length === 0 ? null : workbook.scriptRefs[selected[0]];
    const script = ref == null ? null : runtime.store.get('script', ref.scriptId);
    if (script == null) fail(`the workbook has no script ${unknown[0] ?? name}, its scripts are ${scriptNames(workbook)}`);
    return script;
}

/// The connections that the agent may use on a workbook, with their labels
export function allowedConnections(host: AgentToolHost, workbook: WorkbookScripts): AgentConnection[] {
    const { runtime } = host;
    return agentConnections(
        runtime.store.all('connection') as ReadonlyMap<string, ConnectionState>,
        runtime.store.get('connectionList', 'root'),
        connectionId => host.isConnectionAllowed(workbook, connectionId),
    ).allowed;
}

/// A connection in a line: its name, id, connector and whether it is set up
export function connectionLine(host: AgentToolHost, connection: AgentConnection): string {
    const state = host.runtime.connection(connection.connectionId);
    const notes = [
        connection.embedded === true ? 'the embedded Hyper' : (state == null ? null : connectorInfoOf(state).names.displayShort),
        state?.connectionHealth === ConnectionHealth.ONLINE ? 'online' : 'not set up, the user has to connect it',
    ].filter(note => note != null && note.length > 0);
    return `${connection.name} (${connection.connectionId}): ${notes.join(', ')}`;
}

/// The diagnostics of the analysis of a script, once its analysis is current
export async function scriptDiagnostics(runtime: Runtime, workbookId: string, scriptKey: number): Promise<{ script: ScriptData; text: string; diagnostics: AgentDiagnostic[] }> {
    const current = runtime.store.get('script', scriptKey);
    if (current?.analysisOutdated === true) {
        await runtime.dispatch({ workbook: workbookId }, { kind: 'analyzeOutdatedScript', value: { scriptKey } }).settled;
    }
    const script = runtime.store.get('script', scriptKey);
    if (script == null) fail('the script is gone');
    const diagnostics = (script.editorUpdate?.diagnostics ?? []).map(diagnostic => ({
        severity: diagnostic.severity === core.buffers.editor.EditorDiagnosticSeverity.WARNING ? 'warning' as const : 'error' as const,
        source: core.buffers.editor.EditorDiagnosticSource[diagnostic.source]?.toLowerCase() ?? 'analyzer',
        message: typeof diagnostic.message === 'string' ? diagnostic.message : '',
        offset: diagnostic.textSpan == null ? null : Number(diagnostic.textSpan.offset),
        length: diagnostic.textSpan == null ? 0 : Number(diagnostic.textSpan.length),
    }));
    return { script, text: script.scriptSession.getText(), diagnostics };
}

/// A name of a script in the line of a call, `scripts/orders.sql` is `orders`
export function scriptLabel(name: string): string {
    return scriptDisplayName(name.trim().split(/[\\/]/).pop() ?? name);
}

/// The script that a call names, as the feed shows it
export function namedScript(args: Record<string, unknown>): string {
    const value = args.script;
    return typeof value === 'string' && value.length > 0 ? scriptLabel(value) : 'a script';
}
