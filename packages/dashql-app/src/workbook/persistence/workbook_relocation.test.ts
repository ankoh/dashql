import { afterEach, describe, expect, it, vi } from 'vitest';

import { TestLogger } from '@akohn/dashql/platform/testing/test_logger';
import type { Runtime } from '@akohn/dashql/runtime';
import { relocateWorkbookToNative } from './workbook_relocation.js';

// The successful paths reload the app, which would reload the test frame, so only the cancelled and failed paths are
// tested here.

/// Let the folder picker of the native app return the folder
function pickFolder(folder: string | null) {
    globalThis.dashqlHost = { openDirectory: vi.fn(async () => folder) } as unknown as DashQLHostBridge;
}

/// A runtime whose storage writer flushes the workbook, or fails to, and whose move of the workbook does what it is told
function fakeRuntime(relocate: () => Promise<void> = async () => { }, flushed = true) {
    const writer = { pause: vi.fn(), resume: vi.fn(), flushWorkbook: vi.fn(async () => flushed) };
    const runtime = { storage: writer, relocateWorkbook: vi.fn(relocate) };
    return { writer, runtime, relocate: runtime as unknown as Runtime };
}

afterEach(() => {
    delete globalThis.dashqlHost;
});

describe('relocateWorkbookToNative', () => {
    it('does nothing when the folder picker is cancelled', async () => {
        pickFolder(null);
        const { writer, runtime, relocate } = fakeRuntime();
        expect(await relocateWorkbookToNative('s1', relocate, new TestLogger())).toBe(false);
        expect(writer.pause).not.toHaveBeenCalled();
        expect(runtime.relocateWorkbook).not.toHaveBeenCalled();
    });

    it('resumes the writer when the relocation fails', async () => {
        pickFolder('/Users/me/workbook');
        const { writer, runtime, relocate } = fakeRuntime(async () => { throw new Error('copy failed'); });
        await expect(relocateWorkbookToNative('s1', relocate, new TestLogger())).rejects.toThrow('copy failed');
        expect(writer.pause).toHaveBeenCalledOnce();
        expect(writer.flushWorkbook).toHaveBeenCalledWith('s1');
        expect(runtime.relocateWorkbook).toHaveBeenCalledWith('s1', '/Users/me/workbook');
        expect(writer.resume).toHaveBeenCalledOnce();
    });

    it('refuses to move a workbook whose changes are not saved', async () => {
        pickFolder('/Users/me/workbook');
        // A write of the workbook failed or a hold keeps it, it would be lost with the copy in the origin private file system
        const { writer, runtime, relocate } = fakeRuntime(undefined, false);
        await expect(relocateWorkbookToNative('s1', relocate, new TestLogger())).rejects.toThrow('not saved');
        expect(runtime.relocateWorkbook).not.toHaveBeenCalled();
        expect(writer.pause).not.toHaveBeenCalled();
    });
});
