import * as React from 'react';
import * as core from '@akohn/dashql';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

import { LoggerProvider } from '../../host/logger_provider.js';
import { StorageProvider } from '../../storage/storage_provider.js';
import { TestAppStorage } from '@akohn/dashql/platform/testing/test_app_storage';
import { TEST_WORKBOOK_ID } from '@akohn/dashql/platform/testing/workbook_test_backend';
import { StorageCommands } from '@akohn/dashql/runtime/runtime_storage';
import { StorageWriterView } from './storage_writer_view.js';
import { TestRuntime } from '../../tests/test_runtime.js';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;
beforeAll(async () => { await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED }); });

type StorageWriteStatisticsMap = Map<string, core.StorageWriteStatistics>;

/// The statistics of a workbook as the module hands them out: its keys with the label within the workbook
function ofWorkbook(workbookId: string, statistics: StorageWriteStatisticsMap): core.StorageKeyStatistics[] {
    return [...statistics]
        .filter(([key]) => key.startsWith(`${workbookId}/`))
        .map(([key, statistics]) => ({ key, label: key.slice(workbookId.length + 1), statistics }));
}

const OTHER_WORKBOOK_ID = 'ffffffff-eeee-4ddd-8ccc-bbbbbbbbbbbb';

function stats(lastWrite: number | null, writes = 1): core.StorageWriteStatistics {
    return {
        scheduledWrites: writes + 1,
        writes,
        writtenBytes: writes * 1500,
        writeTimeMs: writes * 1250,
        lastWriteMs: lastWrite,
    };
}

describe('StorageWriterView', () => {
    let container: HTMLDivElement;
    let root: Root;
    let onClose: ReturnType<typeof vi.fn<() => void>>;

    beforeEach(() => {
        container = document.createElement('div');
        container.style.width = '600px';
        container.style.height = '600px';
        container.style.display = 'flex';
        document.body.appendChild(container);
        root = createRoot(container);
        onClose = vi.fn<() => void>();
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        vi.restoreAllMocks();
    });

    async function render(workbookId: string | null, initial: StorageWriteStatisticsMap) {
        vi.spyOn(StorageCommands.prototype, 'getStatistics').mockImplementation(workbookId => ofWorkbook(workbookId, initial));
        await act(async () => root.render(
            <LoggerProvider>
                <StorageProvider storage={new TestAppStorage()}>
                    <TestRuntime>
                        <StorageWriterView workbookId={workbookId} onClose={onClose} />
                    </TestRuntime>
                </StorageProvider>
            </LoggerProvider>,
        ));
    }

    const rows = () => [...container.querySelectorAll<HTMLElement>('[title]')].map(cell => cell.parentElement!.parentElement!);
    const keys = () => [...container.querySelectorAll('[title]')].map(cell => [cell.getAttribute('title'), cell.textContent]);
    const selected = () => rows().findIndex(row => row.hasAttribute('data-selected'));
    const overlayButton = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    const key = (k: string) => act(() => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    });

    it('asks for a workbook without one', async () => {
        await render(null, new Map([[`${TEST_WORKBOOK_ID}/scripts`, stats(1)]]));
        expect(container.textContent).toContain('Select a workbook to see its storage writes');
        act(() => overlayButton('close-overlay')!.click());
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('shows the writes of the workbook, the oldest write first', async () => {
        await render(TEST_WORKBOOK_ID, new Map<string, core.StorageWriteStatistics>([
            [`${TEST_WORKBOOK_ID}/scripts/02.sql`, stats(3000, 2)],
            [`${OTHER_WORKBOOK_ID}/scripts/01.sql`, stats(1000)],
            [`${TEST_WORKBOOK_ID}/dashql-workbook.json`, stats(2000)],
            [`${TEST_WORKBOOK_ID}/scripts/03.sql:delete`, stats(null, 0)],
            ['@manifest/connections/a', stats(4000)],
        ]));
        expect(keys()).toEqual([
            [`${TEST_WORKBOOK_ID}/scripts/03.sql:delete`, 'scripts/03.sql:delete'],
            [`${TEST_WORKBOOK_ID}/dashql-workbook.json`, 'dashql-workbook.json'],
            [`${TEST_WORKBOOK_ID}/scripts/02.sql`, 'scripts/02.sql'],
        ]);
        // The name and the counts of a write, then its duration and size
        const cells = (row: number) => [...rows()[row].firstElementChild!.children].map(cell => cell.textContent ?? '');
        expect(cells(2).slice(0, 3)).toEqual(['scripts/02.sql', '3', '2']);
        expect(cells(0).slice(0, 3)).toEqual(['scripts/03.sql:delete', '1', '0']);
        expect(cells(2).length).toBeGreaterThan(3);
        expect([...cells(2).slice(3), ...cells(0).slice(3)].every(cell => cell !== '')).toBe(true);
    });

    it('follows the statistics of the writer', async () => {
        await render(TEST_WORKBOOK_ID, new Map());
        expect(container.textContent).toContain('Nothing to see here');
        vi.spyOn(StorageCommands.prototype, 'getStatistics').mockImplementation(workbookId => ofWorkbook(workbookId, new Map([[`${TEST_WORKBOOK_ID}/scripts/01.sql`, stats(1)]])));
        await vi.waitFor(() => expect(keys()).toEqual([[`${TEST_WORKBOOK_ID}/scripts/01.sql`, 'scripts/01.sql']]));
    });

    it('inspects an entry and steps through the entries', async () => {
        await render(TEST_WORKBOOK_ID, new Map<string, core.StorageWriteStatistics>([
            [`${TEST_WORKBOOK_ID}/scripts/01.sql`, stats(1000)],
            [`${TEST_WORKBOOK_ID}/scripts/02.sql`, stats(2000)],
            [`${TEST_WORKBOOK_ID}/scripts/03.sql`, stats(3000)],
        ]));
        act(() => rows()[1].click());
        expect(selected()).toBe(1);
        expect(document.body.textContent).toContain('1970-01-01T00:00:02.000Z');

        key('ArrowDown');
        expect(selected()).toBe(2);
        expect(overlayButton('Next entry')!.disabled).toBe(true);
        key('ArrowDown');
        expect(selected()).toBe(2);
        act(() => overlayButton('Previous entry')!.click());
        expect(selected()).toBe(1);
        key('ArrowUp');
        expect(selected()).toBe(0);
        expect(overlayButton('Previous entry')!.disabled).toBe(true);
        key('ArrowUp');
        expect(selected()).toBe(0);
        act(() => overlayButton('Next entry')!.click());
        expect(selected()).toBe(1);

        act(() => overlayButton('Close')!.click());
        expect(selected()).toBe(-1);
        expect(overlayButton('Next entry')).toBeNull();
        key('ArrowDown');
        expect(selected()).toBe(-1);
    });

    it('keeps the inspected entry when a write moves it to another row', async () => {
        await render(TEST_WORKBOOK_ID, new Map<string, core.StorageWriteStatistics>([
            [`${TEST_WORKBOOK_ID}/scripts/01.sql`, stats(1000)],
            [`${TEST_WORKBOOK_ID}/scripts/02.sql`, stats(2000)],
            [`${TEST_WORKBOOK_ID}/scripts/03.sql`, stats(3000)],
        ]));
        act(() => rows()[1].click());
        expect(rows()[selected()].textContent).toContain('scripts/02.sql');

        // A write of the first entry moves it to the end, the entry of the detail moves up a row
        vi.spyOn(StorageCommands.prototype, 'getStatistics').mockImplementation(workbookId => ofWorkbook(workbookId, new Map([
            [`${TEST_WORKBOOK_ID}/scripts/01.sql`, stats(4000, 2)],
            [`${TEST_WORKBOOK_ID}/scripts/02.sql`, stats(2000)],
            [`${TEST_WORKBOOK_ID}/scripts/03.sql`, stats(3000)],
        ])));
        await vi.waitFor(() => expect(keys()[2]?.[1]).toBe('scripts/01.sql'));
        expect(selected()).toBe(0);
        expect(document.body.textContent).toContain('1970-01-01T00:00:02.000Z');

        key('ArrowDown');
        expect(selected()).toBe(1);
        expect(rows()[1].textContent).toContain('scripts/03.sql');
        expect(document.body.textContent).toContain('1970-01-01T00:00:03.000Z');
    });
});
