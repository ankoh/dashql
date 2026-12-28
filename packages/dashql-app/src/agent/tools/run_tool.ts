// The tool that runs scripts of the workbook
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import type { RunEvent } from '@akohn/dashql/platform/workbook/run_events';
import type { WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import { describeRunError, runScriptsOf, runWorkbookReported } from '@akohn/dashql/runtime/workbook_run_report';
import type { Runtime } from '@akohn/dashql/runtime';

import { RunText } from '../agent_output.js';
import { EXIT_FAILED, EXIT_OK, fail, integerArg, scriptLabel, scriptNames, usage, workbookOf, type AgentToolHost, type AgentToolHandler } from './agent_tool.js';

const LOG_CTX = 'agent_tools';

/// The rows of a result that `run` prints by default, and at most
export const DEFAULT_RUN_ROWS = 10;
export const MAX_RUN_ROWS = 10000;

/// The connections that a run of the agent can't use, with the reasons
function unusableConnections(host: AgentToolHost, workbook: WorkbookScripts): Map<string, string> {
    const unusable = new Map<string, string>();
    for (const [connectionId, connection] of host.runtime.store.all('connection')) {
        if (!host.isConnectionAllowed(workbook, connectionId)) {
            unusable.set(connectionId, 'DashQL does not let you use this connection, the user can allow it in the prompt');
        } else if ((connection as ConnectionState).connectionHealth !== ConnectionHealth.ONLINE) {
            unusable.set(connectionId, 'the connection is not set up in DashQL, the user has to connect it');
        }
    }
    return unusable;
}

/// Run scripts of a workbook for the agent: the feed shows the run as any other, the events go to `emit` with the
/// first `rows` rows of every result. A run takes only the connections that the agent may use and that are set up.
export async function runForAgent(host: AgentToolHost, workbook: WorkbookScripts, scripts: readonly string[], refresh: boolean, rows: number, signal: AbortSignal, emit: (event: RunEvent) => void): Promise<void> {
    const { runtime } = host;
    try {
        await runWorkbookReported(runtime, workbook, {
            scripts,
            refresh,
            signal,
            rows,
            unusableConnections: unusableConnections(host, workbook),
            // The agent reads the whole result from its file
            resultFile: async script => {
                if (signal.aborted || host.results == null) return null;
                try {
                    return await runtime.withStoredResult(workbook.workbookId, script, async name => {
                        const data = new Uint8Array(await (await host.results!.readFile(workbook.workbookId, name)).arrayBuffer());
                        return await host.writeFile(workbook.workbookId, 'result', name, data);
                    });
                } catch (error) {
                    host.logger.warn('Cannot write the result of a script for the agent', { workbook: workbook.workbookId, script, error: stringifyError(error) }, LOG_CTX);
                    return null;
                }
            },
            onReportError: error => host.logger.warn('Cannot report a script of the run of the agent', { error: stringifyError(error) }, LOG_CTX),
        }, emit);
    } catch (error) {
        emit({ type: 'run_failed', error: describeRunError(error) });
        emit({ type: 'run_finished', ms: 0, ok: 0, failed: 0, cancelled: 0, notRun: 0, interrupted: signal.aborted });
    }
}

/// The scripts that a call names, every script without names; fails on names that the workbook doesn't have
function runScripts(runtime: Runtime, workbook: WorkbookScripts, names: readonly string[]): string[] {
    const { selected, unknown } = runScriptsOf(runtime.core, workbook, names);
    if (unknown.length > 0) fail(`the workbook has no script ${unknown.join(', ')}, its scripts are ${scriptNames(workbook)}`);
    return names.length === 0 ? [] : selected;
}

/// Follow the agent to the scripts of a run while it runs
export function followRun(host: AgentToolHost, workbook: WorkbookScripts, event: RunEvent): void {
    if (event.type !== 'script_started' && event.type !== 'script_done' && event.type !== 'script_failed') return;
    const ref = workbook.scriptRefs[event.script];
    if (ref != null) host.onFollow(workbook.workbookId, ref.scriptId, 'result');
}

/// `run`: run scripts of the workbook, every script without names, and print their results
export const runTool: AgentToolHandler = {
    name: 'run',
    describe: ({ scripts }) => {
        const names = Array.isArray(scripts) ? scripts.filter((name): name is string => typeof name === 'string' && name.length > 0) : [];
        return names.length === 0 ? 'Run all scripts' : `Run ${names.map(scriptLabel).join(', ')}`;
    },
    async run(host, call, reply, signal) {
        const { runtime } = host;
        const workbook = workbookOf(runtime, call.workbookId);
        const names = call.args.scripts ?? [];
        if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || name.length === 0)) usage('invalid scripts');
        const scripts = runScripts(runtime, workbook, names as string[]);
        const rows = integerArg(call.args, 'rows', DEFAULT_RUN_ROWS, 0, MAX_RUN_ROWS);
        const text = new RunText(reply.out, rows);
        let finished: Extract<RunEvent, { type: 'run_finished' }> | null = null;
        let failed = false;
        await runForAgent(host, workbook, scripts, call.args.refresh === true, rows, signal, event => {
            followRun(host, workbook, event);
            if (event.type === 'run_finished') finished = event;
            if (event.type === 'run_failed' || event.type === 'connection_failed') failed = true;
            text.event(event);
        });
        const end = finished as Extract<RunEvent, { type: 'run_finished' }> | null;
        if (end == null || failed || end.failed + end.cancelled + end.notRun > 0 || end.interrupted) return EXIT_FAILED;
        return EXIT_OK;
    },
};
