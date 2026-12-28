import type { Logger } from '@akohn/dashql/platform/logger/logger';
import { ConnectionHealth } from '@akohn/dashql/platform/connections/connection_state';
import { QueryExecutionStatus, queryIsDone } from '@akohn/dashql/platform/query/query_execution_state';
import { scriptDisplayName } from '@akohn/dashql/platform/workbook/script_types';
import { formatMilliseconds } from '@akohn/dashql-react/format/format';
import { WORKBOOK_LOG_KEY } from './workbook_log.js';
import type { WorkbookActivity } from './workbook_status.js';

/// Something that happened in a workbook, e.g. a query that finished: a line of its log, and the status of the bar of
/// Wobble until something else runs or happens
export interface WorkbookEvent {
    source: 'agent' | 'execute_all' | 'query' | 'files' | 'connection';
    text: string;
    detail?: string | null;
    failed?: boolean;
    scriptKey?: number | null;
}

/// Tell what happened in a workbook
export type ReportWorkbookEvent = (workbookId: string, event: WorkbookEvent) => void;

/// The target of the records of the events
export const WORKBOOK_STATUS_LOG_TARGET = 'workbook_status';

export function logWorkbookEvent(logger: Logger, workbookId: string, event: WorkbookEvent): void {
    const fields = {
        [WORKBOOK_LOG_KEY]: workbookId,
        source: event.source,
        detail: event.detail ?? undefined,
        scriptKey: event.scriptKey != null ? String(event.scriptKey) : undefined,
    };
    if (event.failed) logger.warn(event.text, fields, WORKBOOK_STATUS_LOG_TARGET);
    else logger.info(event.text, fields, WORKBOOK_STATUS_LOG_TARGET);
}

/// What happened in a workbook between two of its states: the queries, the run and the connections that ended, and the
/// questions of the agent that started and ended
export function workbookEvents(prev: WorkbookActivity, next: WorkbookActivity): WorkbookEvent[] {
    return [...queryEvents(prev, next), ...runEvents(prev, next), ...connectionEvents(prev, next), ...agentEvents(prev, next)];
}

/// The queries that finished. A run of all scripts tells its successes as a whole.
function queryEvents(prev: WorkbookActivity, next: WorkbookActivity): WorkbookEvent[] {
    const events: WorkbookEvent[] = [];
    for (const { scriptKey, name, queryId, status, durationMs, error, rows, fromStoredResult } of next.queries) {
        if (!queryIsDone(status)) continue;
        const before = prev.queries.find(q => q.scriptKey === scriptKey);
        if (before != null && before.queryId === queryId && queryIsDone(before.status)) continue;
        if (status === QueryExecutionStatus.SUCCEEDED) {
            if (next.run?.busy) continue;
            // A stored result that a script without a query shows is the workbook opening, no script ran
            if (fromStoredResult && before == null) continue;
            const parts: string[] = [];
            if (fromStoredResult) parts.push('stored result');
            else if (durationMs != null) parts.push(`in ${formatMilliseconds(durationMs)}`);
            if (rows != null) parts.push(rows === 1 ? '1 row' : `${rows.toLocaleString()} rows`);
            events.push({ source: 'query', text: `${name} ran`, detail: parts.length > 0 ? parts.join(' · ') : null, scriptKey });
        } else if (status === QueryExecutionStatus.FAILED) {
            events.push({ source: 'query', text: `${name} failed`, detail: error, failed: true, scriptKey });
        } else {
            events.push({ source: 'query', text: `${name} was stopped`, scriptKey });
        }
    }
    return events;
}

/// The run of all scripts that finished
function runEvents(prev: WorkbookActivity, next: WorkbookActivity): WorkbookEvent[] {
    const run = next.run;
    if (!prev.run?.busy || run == null || run.busy) return [];
    switch (run.phase) {
        case 'succeeded': {
            const skipped = run.skippedScripts > 0 ? ` · ${run.skippedScripts} skipped, they need a connection` : '';
            return [{ source: 'execute_all', text: 'Ran all scripts', detail: `${run.completedScripts} scripts${skipped}` }];
        }
        case 'failed': {
            // The scripts that failed, the others ran on
            const failed = run.failedScripts;
            const detail = failed.length === 1 ? `${scriptDisplayName(failed[0].fileName)}: ${failed[0].message}`
                : failed.length > 1 ? `${failed.length} scripts failed: ${failed.map(f => scriptDisplayName(f.fileName)).join(', ')}` : run.error;
            return [{ source: 'execute_all', text: 'Running all scripts failed', detail, failed: true }];
        }
        default:
            return [{ source: 'execute_all', text: 'Stopped the run of all scripts', detail: `${run.completedScripts}/${run.totalScripts}` }];
    }
}

/// The connections that connected, failed or refreshed their catalog
function connectionEvents(prev: WorkbookActivity, next: WorkbookActivity): WorkbookEvent[] {
    const events: WorkbookEvent[] = [];
    for (const { connectionId, name, health, refreshingCatalog } of next.connections) {
        const before = prev.connections.find(c => c.connectionId === connectionId);
        if (before == null) continue;
        if (before.health !== health && health === ConnectionHealth.ONLINE) {
            events.push({ source: 'connection', text: `Connected to ${name}` });
        } else if (before.health !== health && health === ConnectionHealth.FAILED) {
            events.push({ source: 'connection', text: `Connecting to ${name} failed`, failed: true });
        }
        if (before.refreshingCatalog && !refreshingCatalog) {
            events.push({ source: 'connection', text: `Refreshed the catalog of ${name}` });
        }
    }
    return events;
}

/// The questions of the agent that started and ended
function agentEvents(prev: WorkbookActivity, next: WorkbookActivity): WorkbookEvent[] {
    if (prev.agent == null || next.agent == null) return [];
    const events: WorkbookEvent[] = [];
    for (const turn of next.agent.turns) {
        const before = prev.agent.turns.find(t => t.turnId === turn.turnId);
        if (before == null) {
            events.push({ source: 'agent', text: `Asked the agent: ${turn.question}` });
        } else if (before.status == null || turn.status != null) {
            continue;
        } else if (turn.error != null) {
            events.push({ source: 'agent', text: `The agent failed: ${turn.question}`, detail: turn.error, failed: true });
        } else if (turn.interrupted) {
            events.push({ source: 'agent', text: `The agent stopped: ${turn.question}` });
        } else {
            events.push({ source: 'agent', text: `The agent answered: ${turn.question}`, detail: turn.note, scriptKey: turn.scripts.at(-1)?.scriptKey });
        }
    }
    return events;
}
