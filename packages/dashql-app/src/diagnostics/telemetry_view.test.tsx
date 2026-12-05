import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

import type * as core from '@akohn/dashql';
import { getOPFSRoot } from '@akohn/dashql/platform/opfs_root';
import { createRuntimeTelemetry, readTelemetryFile, telemetryFileName, uuidv7, type TelemetryFileEntry } from '@akohn/dashql/platform/telemetry/telemetry_folder';
import { createTestRuntime, type TestRuntime } from '@akohn/dashql/runtime/testing/test_runtime';
import { readTelemetryEvents, telemetryInstances, TelemetryView, type TelemetryInstance, type TelemetryInstanceEvents } from './telemetry_view.js';

describe('readTelemetryEvents', () => {
    let runtime: TestRuntime | null = null;
    let dir: string | null = null;

    afterEach(async () => {
        await runtime?.destroy();
        runtime = null;
        if (dir != null) await (await getOPFSRoot()).removeEntry(dir, { recursive: true });
        dir = null;
    });

    it('reads the events of a telemetry file, and the ones before an append that stopped halfway', async () => {
        dir = `telemetry-view-test-${crypto.randomUUID()}`;
        const folder = await (await getOPFSRoot()).getDirectoryHandle(dir, { create: true });
        const instanceId = uuidv7();
        const clientId = crypto.randomUUID();
        const telemetry = createRuntimeTelemetry({ folder, clientId, instanceId, appVersion: '1', buildMode: 'production', platform: 'web' });
        runtime = await createTestRuntime({ telemetry });
        const span = runtime.telemetry.beginSpan({ startedAt: 1_000 })!;
        runtime.telemetry.record({ kind: 'setup_step', parent: span, startedAt: 1_000, elapsed: 0.2, outcome: 'ok', attributes: { step: 'initializeCore' } });
        runtime.telemetry.record({ kind: 'setup_done', span, elapsed: 0.5, outcome: 'failed', errorCode: 'setup.hyper' });
        await runtime.telemetry.flush();
        runtime.telemetry.record({ kind: 'view_shown', attributes: { view: 'feed' } });
        await runtime.telemetry.flush();
        const name = telemetryFileName(instanceId, 0);
        const bytes = await readTelemetryFile(folder, name);

        const read = readTelemetryEvents(name, bytes);
        expect(read.torn).toBe(false);
        expect(read.events.map(event => [event.event_index, event.kind, event.outcome, event.error_code])).toEqual([
            [0, 'setup_step', 'ok', null],
            [1, 'setup_done', 'failed', 'setup.hyper'],
            [2, 'view_shown', null, null],
        ]);
        // The columns of the schema under their names, in their order
        expect(Object.keys(read.events[0])).toEqual([
            'client_id', 'instance_id', 'event_index', 'trace_id', 'span_id', 'parent_span_id', 'event_timestamp', 'elapsed',
            'app_version', 'build_mode', 'platform', 'kind', 'workbook_id', 'outcome', 'error_code', 'attributes',
        ]);
        expect([read.events[0].client_id, read.events[0].instance_id]).toEqual([clientId, instanceId]);
        expect(read.events[0].parent_span_id).toBe(read.events[1].span_id);
        expect(read.events[0].trace_id).toMatch(/^[0-9a-f]{32}$/);
        expect(read.events[0].elapsed).toBe(0.2);
        expect(read.events[1].event_timestamp).toBe('1970-01-01T00:00:01.000Z');
        expect(read.events[2].attributes).toBe('{"view":"feed"}');

        const torn = readTelemetryEvents(name, bytes.subarray(0, bytes.byteLength - 20));
        expect(torn.torn).toBe(true);
        expect(torn.events.map(event => event.kind)).toEqual(['setup_step', 'setup_done']);
    });
});

describe('telemetryInstances', () => {
    it('groups the segments by instance, the latest instance first and its first segment first', () => {
        const a = '0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c';
        const b = '0193a1b2-0000-7e5f-8a6b-7c8d9e0f1a2c';
        const file = (instanceId: string, segment: number, size: number): TelemetryFileEntry =>
            ({ instanceId, segment, name: `${instanceId}.${segment}.arrows`, size, startedAt: 1, lastModified: 1 });
        expect(telemetryInstances([file(a, 1, 10), file(a, 0, 20), file(b, 0, 5)])).toEqual([
            { instanceId: a, startedAt: 1, size: 30, segments: [`${a}.0.arrows`, `${a}.1.arrows`] },
            { instanceId: b, startedAt: 1, size: 5, segments: [`${b}.0.arrows`] },
        ]);
    });
});

describe('TelemetryView', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
        container.style.height = '600px';
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    const status: core.TelemetryStatus = {
        clientId: '0193a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b',
        instanceId: '0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c',
        recorded: 3,
        pending: 1,
        flushed: 2,
        flushedBytes: 2048,
        flushes: 1,
        segment: 0,
        failedAppends: 0,
        droppedAttributes: 0,
        lastAppendAt: null,
        lastError: null,
    };
    const older = '0193a1b2-0000-7e5f-8a6b-7c8d9e0f1a2c';
    const instances: TelemetryInstance[] = [
        { instanceId: status.instanceId, startedAt: 1_733_400_000_000, size: 2048, segments: [`${status.instanceId}.0.arrows`] },
        { instanceId: older, startedAt: 1_733_300_000_000, size: 512, segments: [`${older}.0.arrows`] },
    ];
    const shown: TelemetryInstanceEvents = {
        instanceId: status.instanceId,
        torn: false,
        events: [{
            event_index: 0, event_timestamp: '2024-12-05T12:00:00.000Z', kind: 'run', elapsed: 1.5, outcome: 'ok', error_code: null,
            span_id: '0011223344556677', parent_span_id: null, workbook_id: null, attributes: '{"trigger":"execute_all"}',
        }],
    };
    const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

    it('shows the events of this instance', async () => {
        const showInstance = vi.fn<(instanceId: string) => void>();
        act(() => root.render(<TelemetryView status={status} instances={instances} shown={shown} error={null} showInstance={showInstance} onClose={() => {}} />));
        expect(container.textContent).toContain('This instance, 1 events');

        await vi.waitFor(() => expect(container.querySelectorAll('[data-testid="telemetry-row"]')).toHaveLength(1));
        // The list shows the stored columns under their names and the values as stored
        expect(container.textContent).toContain('event_timestamp');
        expect(container.textContent).toContain('2024-12-05T12:00:00.000Z');
        expect(container.textContent).toContain('{"trigger":"execute_all"}');

        // This instance is the latest, the older one is a click away
        expect(button('Newer instance')!.disabled).toBe(true);
        act(() => button('Older instance')!.click());
        expect(showInstance).toHaveBeenCalledWith(older);
    });

    it('says when the instance records no telemetry', () => {
        act(() => root.render(<TelemetryView status={null} instances={[]} shown={null} error={null} showInstance={() => {}} onClose={() => {}} />));
        expect(container.textContent).toContain('This instance records no telemetry');
        expect(container.textContent).toContain('No telemetry events written yet');
    });
});
