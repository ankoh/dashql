import { afterEach, describe, expect, it, vi } from 'vitest';

import { TestLogger } from '@akohn/dashql/platform/testing/test_logger';
import { relocateWorkbookToNative } from './workbook_relocation.js';

// The successful paths reload the app, which would reload the test frame, so only the cancelled and failed paths are
// tested here.

/// Let the folder picker of the native app return the folder
function pickFolder(folder: string | null) {
    globalThis.dashqlHost = { openDirectory: vi.fn(async () => folder) } as unknown as DashQLHostBridge;
}

/// A runtime whose move of the workbook does what it is told
function fakeRuntime(relocate: () => Promise<void> = async () => { }) {
    return { relocateWorkbook: vi.fn(relocate) };
}

afterEach(() => {
    delete globalThis.dashqlHost;
});

describe('relocateWorkbookToNative', () => {
    it('does nothing when the folder picker is cancelled', async () => {
        pickFolder(null);
        const runtime = fakeRuntime();
        expect(await relocateWorkbookToNative('s1', runtime, new TestLogger())).toBe(false);
        expect(runtime.relocateWorkbook).not.toHaveBeenCalled();
    });

    it('reports a relocation that fails', async () => {
        pickFolder('/Users/me/workbook');
        const runtime = fakeRuntime(async () => { throw new Error('copy failed'); });
        await expect(relocateWorkbookToNative('s1', runtime, new TestLogger())).rejects.toThrow('copy failed');
        expect(runtime.relocateWorkbook).toHaveBeenCalledWith('s1', '/Users/me/workbook');
    });
});
