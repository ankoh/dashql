// The events of a reported run (`runWorkbookReported`) on a runtime over the embedded Hyper of the tests
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ConnectionParams } from '../platform/connections/connection_params.js';
import { ConnectionHealth } from '../platform/connections/connection_state.js';
import type { HyperDB } from '../platform/hyperdb/hyperdb_wasm.js';
import { createQueryResponseStreamMetrics, type QueryExecutionResponseStream } from '../platform/query/query_execution_state.js';
import { tableFromArrays } from '../platform/testing/arrow_fixtures.js';
import { openTestHyperDB } from '../platform/testing/test_hyperdb.js';
import type { RunReportEvent } from '../platform/workbook/run_events.js';
import { createTestRuntime, type TestRuntime } from './testing/test_runtime.js';
import { runWorkbookReported } from './workbook_run_report.js';

describe('a reported run of a workbook', () => {
    let runtime: TestRuntime | null = null;
    let database: HyperDB | null = null;

    afterEach(async () => {
        await runtime?.destroy();
        runtime = null;
        await database?.terminate();
        database = null;
    });

    /// Run a workbook of one script whose connection answers with five rows, the events that carry `rows` rows
    async function runEvents(rows: number, connecting = false): Promise<RunReportEvent[]> {
        database = await openTestHyperDB('workbook_run_report_test');
        const rt = await createTestRuntime({ computeDatabase: database });
        runtime = rt;
        // Descending values: rows out of the order of the result would show
        const result = tableFromArrays({ n: Int32Array.from([5, 4, 3, 2, 1]) });
        const stream: QueryExecutionResponseStream = {
            getMetrics: createQueryResponseStreamMetrics,
            getSchema: async () => result.schema,
            read: async function* () { for (const batch of result.batches) yield { type: 'batch' as const, batch }; },
        };
        const connectionId = crypto.randomUUID();
        await rt.addConnection({ connectionId, params: { hyper: { protocol: 'V3_GRPC', endpoint: 'http://hyper' } } as ConnectionParams, channel: { executeQuery: async () => stream }, health: connecting ? ConnectionHealth.CONNECTING : ConnectionHealth.ONLINE });
        const workbook = rt.addWorkbook(connectionId, [['five.sql', 'select n from numbers']], { name: 'report' });
        const events: RunReportEvent[] = [];
        await runWorkbookReported(rt, workbook, {
            scripts: [],
            refresh: false,
            signal: new AbortController().signal,
            rows,
            onReportError: error => { throw error; },
        }, event => events.push(event));
        return events;
    }

    it('reports a connection that the run can not use once, and why its scripts did not run', async () => {
        const rt = await createTestRuntime({ computeDatabase: database = await openTestHyperDB('workbook_run_report_test') });
        runtime = rt;
        const connectionId = crypto.randomUUID();
        const params = { hyper: { protocol: 'V3_GRPC', endpoint: 'http://hyper' } } as ConnectionParams;
        await rt.addConnection({ connectionId, params, channel: { executeQuery: vi.fn() }, health: ConnectionHealth.ONLINE });
        const workbook = rt.addWorkbook(connectionId, [['a.sql', 'select 1'], ['b.sql', 'select 2'], ['c.sql', '/** @manual */ select 3']], { name: 'report' });
        const events: RunReportEvent[] = [];
        const report = (scripts: string[]) => runWorkbookReported(rt, workbook, {
            scripts,
            refresh: false,
            signal: new AbortController().signal,
            rows: 0,
            unusableConnections: new Map([[connectionId, 'not allowed']]),
            onReportError: error => { throw error; },
        }, event => events.push(event));
        await report([]);
        const failed = { type: 'connection_failed', connection: rt.core.runConnectionLabel(params), error: 'not allowed' };
        const skipped = { type: 'script_not_run', reason: 'its connection could not be set up' };
        expect(events.filter(event => event.type === 'connection_failed')).toEqual([failed]);
        expect(events).toContainEqual({ ...skipped, script: 'a.sql' });
        expect(events).toContainEqual({ ...skipped, script: 'b.sql' });
        expect(events.indexOf(events.find(event => event.type === 'connection_failed')!)).toBe(1);
        expect(events.at(-1)).toMatchObject({ type: 'run_finished', ok: 0, failed: 0, notRun: 3 });
    });

    /// The script that such a run reports as done
    async function run(rows: number): Promise<Extract<RunReportEvent, { type: 'script_done' }>> {
        const done = (await runEvents(rows)).find(event => event.type === 'script_done');
        expect(done).toBeDefined();
        return done as Extract<RunReportEvent, { type: 'script_done' }>;
    }

    it('reports the first rows of a result in its order, read from the compute database', async () => {
        const done = await run(2);
        expect(done.rows).toBe(5);
        expect(done.queryId).not.toBeNull();
        // The rows come from the data frame of the analysis without the columns that the computation added
        expect(done.table?.schema.fields.map(field => field.name)).toEqual(['n']);
        expect([...(done.table!.getChild('n')!.toArray() as Int32Array)]).toEqual([5, 4]);
    });

    it('reports the schema of a result without rows when it is asked for none', async () => {
        const done = await run(0);
        expect(done.rows).toBe(5);
        expect(done.table?.numRows).toBe(0);
        expect(done.table?.schema.fields.map(field => field.name)).toEqual(['n']);
    });

    it('reports why a run never started', async () => {
        const events = await runEvents(0, true);
        expect(events).toContainEqual({ type: 'run_failed', error: expect.stringMatching(/^the connection .* is connecting$/) });
        expect(events).toContainEqual({ type: 'script_not_run', script: 'five.sql', reason: 'the run failed' });
        expect(events.at(-1)).toMatchObject({ type: 'run_finished', ok: 0, notRun: 1 });
    });
});
