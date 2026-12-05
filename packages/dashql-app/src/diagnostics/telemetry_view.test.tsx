import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

import type * as core from '@akohn/dashql';
import { getOPFSRoot } from '@akohn/dashql/platform/opfs_root';
import { createRuntimeTelemetry, readTelemetryFile, telemetryFileName, uuidv7, type TelemetryFileEntry } from '@akohn/dashql/platform/telemetry/telemetry_folder';
import { createTestRuntime, type TestRuntime } from '@akohn/dashql/runtime/testing/test_runtime';
import { readTelemetryEvents, TelemetryView, type TelemetryFileEvents } from './telemetry_view.js';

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
        const telemetry = createRuntimeTelemetry({ folder, clientId: crypto.randomUUID(), instanceId, appVersion: '1', buildMode: 'production', platform: 'web' });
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
        expect(read.events.map(event => [event.index, event.kind, event.outcome, event.errorCode])).toEqual([
            [0, 'setup_step', 'ok', null],
            [1, 'setup_done', 'failed', 'setup.hyper'],
            [2, 'view_shown', null, null],
        ]);
        expect(read.events[0].parent).toBe(read.events[1].span);
        expect(read.events[0].elapsed).toBe(0.2);
        expect(read.events[1].timestamp).toBe(1_000);
        expect(read.events[2].attributes).toBe('{"view":"feed"}');

        const torn = readTelemetryEvents(name, bytes.subarray(0, bytes.byteLength - 20));
        expect(torn.torn).toBe(true);
        expect(torn.events.map(event => event.kind)).toEqual(['setup_step', 'setup_done']);
    });
});

describe('TelemetryView', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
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
    const files: TelemetryFileEntry[] = [
        { instanceId: status.instanceId, segment: 0, name: `${status.instanceId}.0.arrows`, size: 2048, startedAt: 1_733_400_000_000, lastModified: 1_733_400_000_000 },
        { instanceId: '0193a1b2-0000-7e5f-8a6b-7c8d9e0f1a2c', segment: 0, name: '0193a1b2-0000-7e5f-8a6b-7c8d9e0f1a2c.0.arrows', size: 512, startedAt: 1_733_300_000_000, lastModified: 1_733_300_000_000 },
    ];
    const events: TelemetryFileEvents = {
        name: `${status.instanceId}.0.arrows`,
        torn: false,
        events: [{ index: 0, timestamp: 1_733_400_000_000, kind: 'run', elapsed: 1.5, outcome: 'ok', errorCode: null, span: '0011223344556677', parent: null, workbookId: null, attributes: '{"trigger":"execute_all"}' }],
    };

    it('shows the status, the instances and the events of the chosen one', () => {
        const select = vi.fn<(name: string) => void>();
        act(() => root.render(<TelemetryView status={status} files={files} events={events} error={null} select={select} onClose={() => {}} />));
        const text = container.textContent ?? '';
        expect(text).toContain(status.clientId);
        expect(text).toContain('3 recorded, 1 pending, 2 written');
        expect(text).toContain('now to segment 0');
        expect(text).toContain(`${status.instanceId} (this)`);
        expect(text).toContain('{"trigger":"execute_all"}');

        const rows = container.querySelectorAll('table[aria-label="Telemetry files"] tbody tr');
        expect(rows).toHaveLength(2);
        act(() => (rows[1] as HTMLElement).click());
        expect(select).toHaveBeenCalledWith(files[1].name);
    });

    it('says when the instance records no telemetry', () => {
        act(() => root.render(<TelemetryView status={null} files={[]} events={null} error={null} select={() => {}} onClose={() => {}} />));
        expect(container.textContent).toContain('This instance records no telemetry.');
    });
});
