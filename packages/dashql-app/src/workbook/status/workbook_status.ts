import type { WorkbookRunState, WorkbookRunStep } from '@akohn/dashql';
import { ConnectionHealth } from '@akohn/dashql/platform/connections/connection_state';
import { QueryExecutionStatus, queryIsDone, type QueryExecutionState } from '@akohn/dashql/platform/query/query_execution_state';
import { scriptDisplayName } from '@akohn/dashql/platform/workbook/script_types';
import { agentActivity, harnessLabel, type AgentSession } from '../../agent/agent_session.js';
import { getQueryStatusText } from '../script_status_model.js';
import type { WorkbookEvent } from './workbook_events.js';

/// The latest query of a script
export interface ScriptQuery {
    scriptKey: number;
    name: string;
    queryId: number;
    status: QueryExecutionStatus;
    durationMs: number | null;
    error: string | null;
    /// The rows that the query received
    rows: number | null;
    fromCache: boolean;
}

/// A connection of the workbook
export interface WorkbookConnection {
    connectionId: string;
    name: string;
    health: ConnectionHealth;
    refreshingCatalog: boolean;
}

/// What the status of a workbook is made of
export interface WorkbookActivity {
    /// The conversation with the agent
    agent: AgentSession | null;
    /// The run of all scripts, the one that runs or the last one
    run: WorkbookRunState | null;
    /// The latest queries of the scripts
    queries: readonly ScriptQuery[];
    connections: readonly WorkbookConnection[];
}

/// The sentence of the bar of Wobble
export interface WorkbookStatus {
    text: string;
    /// A muted detail after the text, e.g. the progress of a run
    detail: string | null;
    /// Does anything run? The dot of Wobble pulses then.
    busy: boolean;
    /// Did the last thing fail? The text is red then.
    failed: boolean;
}

/// The latest queries of the scripts in their order, without the queries that the runtime no longer holds
export function latestScriptQueries(
    scripts: readonly ({ scriptKey: number; fileName: string; latestQueryId: number | null } | null)[],
    readQuery: (queryId: number) => QueryExecutionState | null,
): ScriptQuery[] {
    const queries: ScriptQuery[] = [];
    for (const script of scripts) {
        const query = script?.latestQueryId == null ? null : readQuery(script.latestQueryId);
        if (script?.latestQueryId == null || query == null) continue;
        queries.push({
            scriptKey: script.scriptKey,
            name: scriptDisplayName(script.fileName),
            queryId: script.latestQueryId,
            status: query.status,
            durationMs: query.metrics.queryDurationMs,
            error: query.error?.message ?? null,
            rows: query.metrics.streamMetrics?.totalRowsReceived ?? null,
            fromCache: query.servedFromCache === true,
        });
    }
    return queries;
}

/// The step of a run before its statements run, with the names of the connections
function runStepText(step: WorkbookRunStep, connections: readonly WorkbookConnection[]): string {
    switch (step.type) {
        case 'analyzing':
            return 'Analyzing the scripts';
        case 'planning':
            return 'Planning the run of all scripts';
        case 'checking':
            return `Looking up the stored result of ${scriptDisplayName(step.fileName)}`;
        case 'reading':
            return `Reading the stored result of ${scriptDisplayName(step.fileName)}`;
        case 'connecting':
            return `Connecting to ${step.connectionIds.map(id => connections.find(c => c.connectionId === id)?.name ?? id).join(', ')}`;
        case 'mountingAttachments':
            return 'Mounting the attachments of the workbook';
        case 'mountingResults':
            return 'Mounting the stored results';
    }
}

/// The status of a workbook: what runs, else what needs the user, else what ended last. Null while nothing happened.
/// The agent comes first, then a run of all scripts, a query of a script, the files that are being attached and the
/// connections.
export function workbookStatus(
    { agent, run, queries, connections }: WorkbookActivity,
    attachingFiles: number,
    lastEvent: WorkbookEvent | null,
): WorkbookStatus | null {
    const running = (text: string, detail: string | null = null): WorkbookStatus => ({ text, detail, busy: true, failed: false });

    const activity = agent == null ? null : agentActivity(agent);
    if (agent != null && activity != null && activity.kind !== 'idle') {
        return running(`${harnessLabel(agent.harness)} works on your question`, activity.kind === 'tool' ? activity.text : 'thinking');
    }
    if (run?.busy) {
        const active = run.activeFileName != null ? ` · ${scriptDisplayName(run.activeFileName)}` : '';
        return running(
            run.phase === 'stopping' ? 'Stopping the run of all scripts'
                : run.step != null ? runStepText(run.step, connections)
                    : run.phase === 'planning' ? 'Planning the run of all scripts' : 'Running all scripts',
            run.phase === 'running' ? `${run.completedScripts}/${run.totalScripts}${active}` : null,
        );
    }
    const query = queries.find(query => !queryIsDone(query.status));
    if (query != null) return running(`Running ${query.name}`, getQueryStatusText(query.status));
    if (attachingFiles > 0) return running(attachingFiles === 1 ? 'Attaching a file' : `Attaching ${attachingFiles} files`);
    for (const { name, health, refreshingCatalog } of connections) {
        if (health === ConnectionHealth.CONNECTING) return running(`Connecting to ${name}`);
        if (health === ConnectionHealth.ONLINE && refreshingCatalog) return running(`Refreshing the catalog of ${name}`);
    }

    const offline = connections.find(connection => connection.health !== ConnectionHealth.ONLINE);
    if (offline != null) {
        const detail = offline.health === ConnectionHealth.FAILED ? 'the connection failed' : null;
        return { text: `${offline.name} is not connected`, detail, busy: false, failed: false };
    }

    if (lastEvent == null) return null;
    return { text: lastEvent.text, detail: lastEvent.detail ?? null, busy: false, failed: lastEvent.failed ?? false };
}
