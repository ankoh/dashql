import { describe, expect, it, vi } from 'vitest';

import type { WorkbookRunState } from '@akohn/dashql';
import { ConnectionHealth } from '@akohn/dashql/platform/connections/connection_state';
import { QueryExecutionStatus, type QueryExecutionState } from '@akohn/dashql/platform/query/query_execution_state';
import { LogLevel } from '@akohn/dashql/platform/logger/log_buffer';
import { TestLogger } from '@akohn/dashql/platform/testing/test_logger';
import { harnessLabel, type AgentSession, type AgentTurn } from '../../agent/agent_session.js';
import { logWorkbookEvent, workbookEvents, WORKBOOK_STATUS_LOG_TARGET, type WorkbookEvent } from './workbook_events.js';
import { latestScriptQueries, workbookStatus, type ScriptQuery, type WorkbookActivity, type WorkbookConnection } from './workbook_status.js';

function query(scriptKey: number, queryId: number, status: QueryExecutionStatus, extra: Partial<ScriptQuery> = {}): ScriptQuery {
    return {
        scriptKey, name: `${scriptKey}_script`, queryId, status, durationMs: 120, error: null,
        rows: 42, fromCache: false, ...extra,
    };
}

function execution(phase: WorkbookRunState['phase'], extra: Partial<WorkbookRunState> = {}): WorkbookRunState {
    return {
        phase, busy: phase === 'planning' || phase === 'running' || phase === 'stopping', totalScripts: 3, completedScripts: 1, totalStatements: 3, completedStatements: 1,
        activeFileName: '2_revenue.sql', activeStatementIndex: 0, activeStatementCount: 1,
        error: null, skippedScripts: 0, skippedFiles: [], waitingFiles: [], failedScripts: [], step: null, ...extra,
    };
}

function connection(health: ConnectionHealth, extra: Partial<WorkbookConnection> = {}): WorkbookConnection {
    return { connectionId: 'c1', name: 'Trino', health, refreshingCatalog: false, ...extra };
}

/// A conversation of Claude Code with one question
function agent(turn: Partial<AgentTurn> = {}): AgentSession {
    return {
        workbookId: 'w1',
        harness: 'claude',
        turns: [{ turnId: 1, question: 'how many orders', status: 'working', interrupted: false, error: null, note: null, files: [], steps: [], scripts: [], ...turn }],
        onReset: vi.fn(),
        onShowScript: vi.fn(),
        onStop: vi.fn(),
    };
}

const activity = (parts: Partial<WorkbookActivity>): WorkbookActivity => ({ agent: null, run: null, queries: [], connections: [], ...parts });

const HARNESS = harnessLabel('claude');
const RUNNING = query(1, 10, QueryExecutionStatus.RUNNING);

describe('Workbook status', () => {
    const status = (parts: Partial<WorkbookActivity>, attachingFiles = 0, lastEvent: WorkbookEvent | null = null) =>
        workbookStatus(activity(parts), attachingFiles, lastEvent);
    const running = (text: string, detail: string | null = null) => ({ text, detail, busy: true, failed: false });

    it('tells what runs, then what needs the user, then what ended last', () => {
        const failed: WorkbookEvent = { source: 'query', text: '1_script failed', detail: 'no such table', failed: true };
        const offline = connection(ConnectionHealth.FAILED);
        const connecting = connection(ConnectionHealth.CONNECTING, { connectionId: 'c2', name: 'Hyper' });
        expect(status({})).toBeNull();
        expect(status({}, 0, { source: 'files', text: 'Attached a.parquet' })).toEqual({ text: 'Attached a.parquet', detail: null, busy: false, failed: false });
        expect(status({}, 0, failed)).toEqual({ text: '1_script failed', detail: 'no such table', busy: false, failed: true });
        expect(status({ connections: [offline] }, 0, failed)).toEqual({ text: 'Trino is not connected', detail: 'the connection failed', busy: false, failed: false });
        // What runs in its order: the agent, all scripts instead of their queries, a query, files, connections
        const connections = [offline, connecting];
        expect(status({ connections }, 0, failed)).toEqual(running('Connecting to Hyper'));
        expect(status({ connections }, 1, failed)).toEqual(running('Attaching a file'));
        expect(status({ connections }, 2, failed)).toEqual(running('Attaching 2 files'));
        const queries = [query(2, 11, QueryExecutionStatus.SUCCEEDED), RUNNING];
        expect(status({ connections, queries }, 2, failed)).toEqual(running('Running 1_script', 'Executing query'));
        expect(status({ connections, queries, run: execution('running') }, 2, failed)).toEqual(running('Running all scripts', '1/3 · 2_revenue'));
        expect(status({ connections, queries, run: execution('running'), agent: agent() }, 2, failed)).toMatchObject({ detail: 'thinking', busy: true });
    });

    it('tells the steps of a run before its statements run, with the names of the connections', () => {
        const step = (phase: WorkbookRunState['phase'], runStep: WorkbookRunState['step']) =>
            status({ run: execution(phase, { step: runStep }), connections: [connection(ConnectionHealth.ONLINE)] });
        expect(step('planning', null)).toEqual(running('Planning the run of all scripts'));
        expect(step('planning', { type: 'analyzing' })).toEqual(running('Analyzing the scripts'));
        expect(step('planning', { type: 'checking', fileName: '2_revenue.sql' })).toEqual(running('Looking up the stored result of 2_revenue'));
        expect(step('planning', { type: 'reading', fileName: '2_revenue.sql' })).toEqual(running('Reading the stored result of 2_revenue'));
        expect(step('planning', { type: 'connecting', connectionIds: ['c1', 'c9'] })).toEqual(running('Connecting to Trino, c9'));
        expect(step('running', { type: 'mountingAttachments' })).toEqual(running('Mounting the attachments of the workbook', '1/3 · 2_revenue'));
        expect(step('stopping', null)).toEqual(running('Stopping the run of all scripts'));
    });

    it('tells the connections that connect, refresh their catalog or are not connected', () => {
        const refreshing = connection(ConnectionHealth.ONLINE, { refreshingCatalog: true });
        expect(status({ connections: [refreshing] })).toEqual(running('Refreshing the catalog of Trino'));
        expect(status({ connections: [connection(ConnectionHealth.ONLINE)] })).toBeNull();
        expect(status({ connections: [connection(ConnectionHealth.NOT_STARTED)] })).toEqual({ text: 'Trino is not connected', detail: null, busy: false, failed: false });
    });

    it('tells the tool of the agent that runs and that the agent thinks between its tools', () => {
        const text = expect.stringContaining(HARNESS);
        expect(status({ agent: agent() })).toEqual(running(text, 'thinking'));
        const tool = { kind: 'tool' as const, label: 'dashql script edit orders', toolUseId: null, startedAt: 1, endedAt: null, failed: false };
        expect(status({ agent: agent({ steps: [tool] }) })).toEqual(running(text, 'dashql script edit orders'));
        // A tool that ended leaves the agent thinking, the last tool is no longer what it does
        expect(status({ agent: agent({ status: 'dashql script edit orders', steps: [{ ...tool, endedAt: 2 }] }) })?.detail).toBe('thinking');
        expect(status({ agent: agent({ status: null }) })).toBeNull();
    });

    it('reads the latest query of each script in feed order, without the queries the runtime no longer holds', () => {
        const script = (scriptKey: number, fileName: string, latestQueryId: number | null) => ({ scriptKey, fileName, latestQueryId });
        const held = (status: QueryExecutionStatus) => ({ status, metrics: { queryDurationMs: 5, streamMetrics: { totalRowsReceived: 2 } }, error: null }) as unknown as QueryExecutionState;
        const queries = new Map([[10, held(QueryExecutionStatus.SUCCEEDED)], [30, held(QueryExecutionStatus.RUNNING)]]);
        const scripts = [script(3, '3_c.sql', 30), script(1, '1_a.sql', 10), script(2, '2_b.sql', null), null, script(4, '4_d.sql', 40)];
        expect(latestScriptQueries(scripts, queryId => queries.get(queryId) ?? null).map(q => [q.scriptKey, q.name, q.queryId, q.status])).toEqual([
            [3, '3_c', 30, QueryExecutionStatus.RUNNING],
            [1, '1_a', 10, QueryExecutionStatus.SUCCEEDED],
        ]);
    });
});

describe('Workbook events', () => {
    const events = (prev: Partial<WorkbookActivity>, next: Partial<WorkbookActivity>) =>
        workbookEvents(activity(prev), activity(next)).map(event => [event.text, event.detail ?? null, event.failed ?? false]);

    it('tells the queries that finish, without the successes of a run of all scripts', () => {
        const queries = [RUNNING, query(2, 11, QueryExecutionStatus.RUNNING)];
        const done = [query(1, 10, QueryExecutionStatus.SUCCEEDED), query(2, 11, QueryExecutionStatus.FAILED, { error: 'no such table' })];
        expect(events({ queries }, { queries: done })).toEqual([
            ['1_script ran', 'in 120 ms · 42 rows', false],
            ['2_script failed', 'no such table', true],
        ]);
        expect(events({ queries }, { queries: done, run: execution('running') })).toEqual([['2_script failed', 'no such table', true]]);
        // Nothing new, nothing to tell
        expect(events({ queries: done }, { queries: done })).toEqual([]);
        // A query that started and finished between two renders
        const stored = [query(1, 12, QueryExecutionStatus.SUCCEEDED, { fromCache: true })];
        expect(events({ queries: done }, { queries: stored })).toEqual([['1_script ran', 'stored result · 42 rows', false]]);
        // The stored result of a script that showed no query is the workbook opening
        expect(events({}, { queries: stored })).toEqual([]);
        expect(events({ queries }, { queries: [query(1, 10, QueryExecutionStatus.CANCELLED)] })).toEqual([['1_script was stopped', null, false]]);
    });

    it('tells the end of a run of all scripts', () => {
        const ended = (phase: WorkbookRunState['phase'], extra: Partial<WorkbookRunState> = {}) =>
            events({ run: execution('running') }, { run: execution(phase, extra) });
        expect(events({}, { run: execution('running') })).toEqual([]);
        expect(ended('succeeded', { completedScripts: 3, skippedScripts: 1 })).toEqual([['Ran all scripts', '3 scripts · 1 skipped, they need a connection', false]]);
        expect(ended('failed', { error: 'boom' })).toEqual([['Running all scripts failed', 'boom', true]]);
        // The scripts that failed, the others ran on
        const one = [{ fileName: 'a.sql', message: 'boom' }];
        expect(ended('failed', { error: 'boom', failedScripts: one })).toEqual([['Running all scripts failed', 'a: boom', true]]);
        const two = [...one, { fileName: 'b.sql', message: 'bang' }];
        expect(ended('failed', { error: 'boom', failedScripts: two })).toEqual([['Running all scripts failed', '2 scripts failed: a, b', true]]);
        expect(events({ run: execution('stopping') }, { run: execution('cancelled') })).toEqual([['Stopped the run of all scripts', '1/3', false]]);
        expect(events({ run: execution('succeeded') }, { run: execution('succeeded') })).toEqual([]);
    });

    it('tells the connections that connect or fail and refreshed catalogs', () => {
        const connecting = { connections: [connection(ConnectionHealth.CONNECTING)] };
        const online = { connections: [connection(ConnectionHealth.ONLINE)] };
        expect(events(connecting, online)).toEqual([['Connected to Trino', null, false]]);
        expect(events(connecting, { connections: [connection(ConnectionHealth.FAILED)] })).toEqual([['Connecting to Trino failed', null, true]]);
        expect(events({ connections: [connection(ConnectionHealth.ONLINE, { refreshingCatalog: true })] }, online)).toEqual([['Refreshed the catalog of Trino', null, false]]);
        expect(events({}, online)).toEqual([]);
    });

    it('tells a new question of the agent, an answer, a question that the user stopped and one that failed', () => {
        const ended = (turn: Partial<AgentTurn>) => events({ agent: agent() }, { agent: agent({ status: null, ...turn }) });
        expect(events({ agent: { ...agent(), turns: [] } }, { agent: agent() })).toEqual([['Asked the agent: how many orders', null, false]]);
        expect(ended({ note: 'There are 42 orders' })).toEqual([['The agent answered: how many orders', 'There are 42 orders', false]]);
        expect(ended({ interrupted: true })).toEqual([['The agent stopped: how many orders', null, false]]);
        expect(ended({ error: 'The harness exited with code 1' })).toEqual([['The agent failed: how many orders', 'The harness exited with code 1', true]]);
    });

    it('logs an event to the log of the app, a failure as a warning', () => {
        const logger = new TestLogger();
        logWorkbookEvent(logger, 'w1', { source: 'query', text: '1_orders ran', detail: 'in 12 ms', scriptKey: 1 });
        logWorkbookEvent(logger, 'w1', { source: 'query', text: '2_revenue failed', detail: 'no such table', failed: true });
        const records = [0, 1].map(i => logger.buffer.at(i)!);
        expect(records.map(r => [r.level, r.target, r.message, r.keyValues])).toEqual([
            [LogLevel.Info, WORKBOOK_STATUS_LOG_TARGET, '1_orders ran', { workbookId: 'w1', source: 'query', detail: 'in 12 ms', scriptKey: '1' }],
            [LogLevel.Warn, WORKBOOK_STATUS_LOG_TARGET, '2_revenue failed', { workbookId: 'w1', source: 'query', detail: 'no such table', scriptKey: undefined }],
        ]);
    });
});
