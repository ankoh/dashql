// An import that replaces a workbook of the runtime with a native folder: the files of the folder are the ones of the
// user, the runtime holds the replaced version until the app reloads.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NATIVE_FILE_SYSTEM } from '../platform/native_fs.js';
import { NativeStorageBackend } from '../platform/storage/native_storage_backend.js';
import { StorageBackendType } from '../platform/storage/storage_backend.js';
import { TestAppStorage } from '../platform/testing/test_app_storage.js';
import { fsStore, makeFsMock, resetFsStore } from '../platform/testing/test_fs_mock.js';
import { TEST_CONNECTION_ID, TEST_WORKBOOK_ID, testWorkbook } from '../platform/testing/workbook_test_backend.js';
import { createTestRuntime, testCore, type TestRuntime } from './testing/test_runtime.js';

/// The desktop app of the tests, its file system is a mock
const electron = globalThis as { dashqlHost?: unknown };

const OLD_DIR = '/tmp/old';
const NEW_DIR = '/tmp/new';

describe('a workbook that a native folder replaces', () => {
    let storage: TestAppStorage;
    let runtime: TestRuntime | null = null;

    beforeEach(async () => {
        resetFsStore();
        electron.dashqlHost = { fs: makeFsMock() };
        storage = new TestAppStorage(await testCore());
        await storage.initialize();
    });
    afterEach(async () => {
        await runtime?.destroy();
        runtime = null;
        delete electron.dashqlHost;
    });

    const WORKBOOK = testWorkbook({ workbookId: TEST_WORKBOOK_ID, scripts: [{ name: 'a.sql', connectionId: TEST_CONNECTION_ID }] });
    /// Write a folder with the workbook, whose workbook file lists only `a.sql`
    async function seedFolder(dir: string, scripts: Record<string, string>) {
        const native = new NativeStorageBackend(dir, NATIVE_FILE_SYSTEM, await testCore());
        await native.saveWorkbook(TEST_WORKBOOK_ID, WORKBOOK);
        for (const [name, text] of Object.entries(scripts)) await native.saveScript(TEST_WORKBOOK_ID, name, text);
    }
    /// The runtime with the workbook, in the old native folder or in the origin private file system
    async function restoreOld(type: StorageBackendType) {
        if (type === StorageBackendType.Native) {
            await seedFolder(OLD_DIR, { 'a.sql': 'select old' });
            await storage.upsertWorkbookEntry({ path: TEST_WORKBOOK_ID, storageType: type, nativePath: OLD_DIR });
        } else {
            await storage.saveWorkbook(TEST_WORKBOOK_ID, WORKBOOK);
            await storage.saveScript(TEST_WORKBOOK_ID, 'a.sql', 'select old');
        }
        runtime = await createTestRuntime({ storage });
        await runtime.restore();
        return runtime;
    }
    async function replace(rt: TestRuntime) {
        const preview = await rt.readImport({ folder: storage.importFolder(NEW_DIR) });
        expect(preview.conflict).toMatchObject({ workbookId: TEST_WORKBOOK_ID });
        return await rt.commitImport(preview.importId, { conflict: 'replace' });
    }
    function edit(rt: TestRuntime, text: string) {
        const [scriptKey] = rt.store.get('workbook', TEST_WORKBOOK_ID)!.scriptKeys;
        expect(rt.dispatch({ workbook: TEST_WORKBOOK_ID }, { kind: 'setScriptText', value: { scriptKey, text } }).ok).toBe(true);
    }
    const textsOf = (dir: string) => Object.fromEntries([...fsStore.files].filter(([path]) => path.startsWith(`${dir}/scripts/`)));

    it.each([StorageBackendType.Native, StorageBackendType.OPFS])('lists the scripts of the new folder and leaves their texts, from %s', async type => {
        const rt = await restoreOld(type);
        await seedFolder(NEW_DIR, { 'a.sql': 'select new', 'b.sql': 'select added' });
        const texts = textsOf(NEW_DIR);
        await expect(replace(rt)).resolves.toMatchObject({ workbookId: TEST_WORKBOOK_ID, restored: false });

        const file = JSON.parse(fsStore.files.get(`${NEW_DIR}/dashql-workbook.json`)!);
        expect(file.scripts.map((script: { name: string }) => script.name)).toEqual(['a.sql', 'b.sql']);
        // The runtime holds the replaced version until the app reloads, nothing of it is written into the folder
        edit(rt, 'select edited');
        rt.dispatch({ workbook: TEST_WORKBOOK_ID }, { kind: 'renameWorkbook', value: { name: 'Edited' } });
        await rt.storage.flush();
        expect(textsOf(NEW_DIR)).toEqual(texts);
        expect(JSON.parse(fsStore.files.get(`${NEW_DIR}/dashql-workbook.json`)!)).toEqual(file);
        if (type === StorageBackendType.Native) expect(textsOf(OLD_DIR)).toEqual({ [`${OLD_DIR}/scripts/a.sql`]: 'select old' });
    });

    it.each([StorageBackendType.Native, StorageBackendType.OPFS])('never overwrites the new folder when the import fails after it was registered, from %s', async type => {
        const rt = await restoreOld(type);
        await seedFolder(NEW_DIR, { 'a.sql': 'select new', 'b.sql': 'select added' });
        const texts = textsOf(NEW_DIR);
        // The script list of the workbook file can't be written
        const saveWorkbook = vi.spyOn(storage, 'saveWorkbook').mockRejectedValue(new Error('the folder is full'));
        await expect(replace(rt)).rejects.toThrow('the folder is full');
        saveWorkbook.mockRestore();

        edit(rt, 'select edited');
        await rt.storage.flush();
        expect(textsOf(NEW_DIR)).toEqual(texts);
        // The write waits until the user decided between the version on disk and the one of the app
        expect(rt.store.get('storage', 'root')!.blocked).toEqual([{ workbookId: TEST_WORKBOOK_ID, reason: 'changedOnDisk' }]);
    });

    it('writes on into the old files when the new folder can not be registered', async () => {
        const rt = await restoreOld(StorageBackendType.Native);
        await seedFolder(NEW_DIR, { 'a.sql': 'select new' });
        const texts = textsOf(NEW_DIR);
        vi.spyOn(storage, 'registerNativeWorkbook').mockRejectedValue(new Error('no such folder'));
        await expect(replace(rt)).rejects.toThrow('no such folder');

        edit(rt, 'select edited');
        await rt.storage.flush();
        expect(textsOf(OLD_DIR)).toEqual({ [`${OLD_DIR}/scripts/a.sql`]: 'select edited' });
        expect(textsOf(NEW_DIR)).toEqual(texts);
        expect(rt.storage.isWorkbookHeld(TEST_WORKBOOK_ID)).toBe(false);
    });
});
