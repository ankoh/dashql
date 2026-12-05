// The telemetry events of a runtime (docs/wip/telemetry.md): the events of the page and of the runs, appended to the
// file of the instance in a folder of the test root and read back as an Arrow IPC stream
import * as arrow from 'apache-arrow';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ConnectionParams } from '../platform/connections/connection_params.js';
import type { HyperDB } from '../platform/hyperdb/hyperdb_wasm.js';
import { getOPFSRoot } from '../platform/opfs_root.js';
import { createQueryResponseStreamMetrics, type QueryExecutionResponseStream } from '../platform/query/query_execution_state.js';
import { tableFromArrays } from '../platform/testing/arrow_fixtures.js';
import { openTestHyperDB } from '../platform/testing/test_hyperdb.js';
import { createRuntimeTelemetry, listTelemetryFiles, readTelemetryClientId, readTelemetryFile, telemetryFileName, uuidv7 } from '../platform/telemetry/telemetry_folder.js';
import { createTestRuntime, type TestRuntime } from './testing/test_runtime.js';

/// The events of a file as plain rows
function readEvents(bytes: Uint8Array): Record<string, unknown>[] {
    return arrow.tableFromIPC(bytes).toArray().map(row => row.toJSON() as Record<string, unknown>);
}

describe('the telemetry events of a runtime', () => {
    let runtime: TestRuntime | null = null;
    let database: HyperDB | null = null;
    let dir: string | null = null;

    afterEach(async () => {
        await runtime?.destroy();
        runtime = null;
        await database?.terminate();
        database = null;
        if (dir != null) await (await getOPFSRoot()).removeEntry(dir, { recursive: true });
        dir = null;
    });

    async function setup() {
        dir = `telemetry-test-${crypto.randomUUID()}`;
        const folder = await (await getOPFSRoot()).getDirectoryHandle(dir, { create: true });
        const clientId = await readTelemetryClientId(folder);
        const instanceId = uuidv7();
        const telemetry = createRuntimeTelemetry({ folder, clientId, instanceId, appVersion: '0.0.41', buildMode: 'development', platform: 'web' });
        database = await openTestHyperDB('runtime_telemetry_test');
        runtime = await createTestRuntime({ computeDatabase: database, telemetry });
        return { runtime, folder, clientId, instanceId };
    }

    it('keeps the client of the folder', async () => {
        dir = `telemetry-test-${crypto.randomUUID()}`;
        const folder = await (await getOPFSRoot()).getDirectoryHandle(dir, { create: true });
        const clientId = await readTelemetryClientId(folder);
        expect(clientId).toMatch(/^[0-9a-f-]{36}$/);
        expect(await readTelemetryClientId(folder)).toBe(clientId);
    });

    it('appends the events of the page and of a run to the file of the instance', async () => {
        const { runtime: rt, folder, clientId, instanceId } = await setup();

        // The page: a setup whose steps are its children, a view, an attribute that the kind doesn't have
        const appSetup = rt.telemetry.beginSpan({ startedAt: 1_000 });
        expect(appSetup).not.toBeNull();
        rt.telemetry.record({ kind: 'setup_step', parent: appSetup!, startedAt: 1_000, elapsed: 0.25, outcome: 'ok', attributes: { step: 'initializeCore' } });
        rt.telemetry.record({ kind: 'setup_done', span: appSetup!, elapsed: 0.5, attributes: { workbooks: 3 } });
        rt.telemetry.record({ kind: 'view_shown', attributes: { view: 'feed', text: 'select secret' } });
        // A kind that isn't one is logged, the caller goes on
        const warn = vi.spyOn(rt.logger, 'warn');
        rt.telemetry.record({ kind: 'query_text' });
        expect(warn).toHaveBeenCalledWith('A telemetry event was not recorded', expect.objectContaining({ kind: 'query_text' }), 'telemetry');

        // A run of a workbook of one script
        const result = tableFromArrays({ n: Int32Array.from([1, 2, 3]) });
        const stream: QueryExecutionResponseStream = {
            getMetrics: createQueryResponseStreamMetrics,
            getSchema: async () => result.schema,
            read: async function* () { for (const batch of result.batches) yield { type: 'batch' as const, batch }; },
        };
        const connectionId = crypto.randomUUID();
        await rt.addConnection({ connectionId, params: { hyper: { protocol: 'V3_GRPC', endpoint: 'http://hyper' } } as ConnectionParams, channel: { executeQuery: async () => stream } });
        const workbook = rt.addWorkbook(connectionId, [['three.sql', 'select n from numbers']], { name: 'telemetry' });
        expect((await rt.runWorkbook(workbook.workbookId)).outcome.failure).toBeNull();

        await rt.telemetry.flush();
        const status = rt.telemetry.status()!;
        expect(status.clientId).toBe(clientId);
        expect(status.instanceId).toBe(instanceId);
        expect(status.pending).toBe(0);
        expect(status.recorded).toBe(status.flushed);
        expect(status.droppedAttributes).toBe(1);
        expect(status.failedAppends).toBe(0);

        const files = await listTelemetryFiles(folder);
        expect(files.map(file => file.name)).toEqual([telemetryFileName(instanceId, 0)]);
        expect(status.segment).toBe(0);
        expect(files[0].size).toBe(status.flushedBytes);
        const events = readEvents(await readTelemetryFile(folder, telemetryFileName(instanceId, 0)));
        expect(events.map(event => event.kind)).toEqual(['setup_step', 'setup_done', 'view_shown', 'script_run', 'run']);
        expect(events.map(event => event.event_index)).toEqual([0, 1, 2, 3, 4]);
        for (const event of events) {
            expect(event.app_version).toBe('0.0.41');
            expect(event.build_mode).toBe('development');
            expect(event.platform).toBe('web');
        }
        const [step, done, view, script, run] = events;
        expect(step.trace_id).toEqual(done.trace_id);
        expect(step.parent_span_id).toEqual(done.span_id);
        expect(done.parent_span_id).toBeNull();
        expect(done.elapsed).toBe(0.5);
        expect(Number(done.event_timestamp)).toBe(1_000);
        expect(JSON.parse(done.attributes as string)).toEqual({ workbooks: 3 });
        expect(JSON.parse(view.attributes as string)).toEqual({ view: 'feed' });
        expect(script.parent_span_id).toEqual(run.span_id);
        expect(script.outcome).toBe('ok');
        expect(JSON.parse(script.attributes as string)).toEqual({ connector: 'hyper' });
        expect(run.outcome).toBe('ok');
        expect(JSON.parse(run.attributes as string)).toEqual({ trigger: 'execute_all', scripts: 1, ok: 1, failed: 0, cancelled: 0, cached: 0, not_run: 0 });
        expect(run.workbook_id).not.toBeNull();
    });

    it('appends only the events since the last flush', async () => {
        const { runtime: rt, folder, instanceId } = await setup();
        rt.telemetry.record({ kind: 'view_shown', attributes: { view: 'feed' } });
        await rt.telemetry.flush();
        const first = (await readTelemetryFile(folder, telemetryFileName(instanceId, 0))).byteLength;
        await rt.telemetry.flush();
        expect((await readTelemetryFile(folder, telemetryFileName(instanceId, 0))).byteLength).toBe(first);
        rt.telemetry.record({ kind: 'view_shown', attributes: { view: 'dashboard' } });
        await rt.telemetry.flush();
        const events = readEvents(await readTelemetryFile(folder, telemetryFileName(instanceId, 0)));
        expect(events.map(event => JSON.parse(event.attributes as string).view)).toEqual(['feed', 'dashboard']);
        expect(rt.telemetry.status()!.flushes).toBe(2);
    });

    it('records nothing without telemetry', async () => {
        runtime = await createTestRuntime();
        expect(runtime.telemetry.beginSpan()).toBeNull();
        runtime.telemetry.record({ kind: 'view_shown' });
        await runtime.telemetry.flush();
        expect(runtime.telemetry.status()).toBeNull();
    });
});
