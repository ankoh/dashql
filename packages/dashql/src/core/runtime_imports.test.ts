import * as dashql from './index.js';

import { loadCoreWasm, MemoryStorage, testPlatform } from './testing/test_fixture.js';

let dql: dashql.DashQL | null = null;
beforeAll(async () => {
    dql = await dashql.DashQL.create({ wasmBinary: await loadCoreWasm() });
});
afterEach(() => {
    dql!.resetUnsafe();
});

/// The ids of a stored workbook and its connection, UUIDs
const WB = '11111111-1111-4111-8111-111111111111';
const CONNECTION = '22222222-2222-4222-8222-222222222222';
/// A connection of the app that describes the same database under another id
const EXISTING = '33333333-3333-4333-8333-333333333333';
const TRINO = { trino: { endpoint: 'https://trino.example' } };

/// An archive of the test: the entries in memory, a table as the Arrow IPC of its rows instead of Parquet
interface TestArchive {
    entries: { filename: string; table: Uint8Array | null; file: unknown }[];
}

/// The archives of a test platform without zip.js and Hyper
function testArchives(handles: dashql.RuntimeHandles): dashql.RuntimeArchives {
    const archive = (handle: number) => handles.get(handle) as TestArchive;
    return {
        write: async entries => ({
            entries: entries.map(entry => ({ filename: entry.fileName, table: entry.table, file: entry.file == null ? null : handles.get(entry.file) })),
        }) as unknown as Blob,
        bytes: async () => new TextEncoder().encode('archive'),
        entries: async handle => archive(handle).entries.map(entry => ({ filename: entry.filename, directory: false })),
        readText: async () => { throw new Error('the archive holds no texts'); },
        readTable: async (handle, index) => archive(handle).entries[index].table!,
        readFile: async (handle, index) => ({ file: archive(handle).entries[index].file as Blob, crc32: null }),
        close: async () => { },
    };
}

/// A runtime over a storage that holds a workbook on a Trino connection with a script and an attachment
function createRuntime() {
    const storage = new MemoryStorage();
    storage.workbooks.set(WB, {
        formatVersion: 11,
        workbookId: WB,
        name: 'Sales',
        connections: [{ connectionId: CONNECTION, params: TRINO }],
        scripts: [{ name: 'a.sql', connectionId: CONNECTION }],
        attachments: [{ name: 'data.parquet' }],
        metadata: {},
    });
    storage.scripts.set(WB, new Map([['a.sql', 'select 1']]));
    storage.dataFiles.set(WB, new Map([['data.parquet', new Uint8Array([1, 2, 3])]]));
    storage.order.push(WB);
    const test = testPlatform(storage);
    const platform = { ...test.platform, archives: testArchives(test.platform.handles) };
    const runtime = dql!.createRuntime(platform);
    runtime.runCatalogLoader(false);
    return { runtime, platform, storage, clock: test.clock };
}

describe('The imports and exports of the runtime', () => {
    it('export an archive and import it as a new workbook', async () => {
        const { runtime, platform, storage } = createRuntime();
        const exported = await runtime.exportWorkbook(WB, {});

        // The export gave the workbook and its connection fresh ids, the import registers it as a new workbook
        const preview = await runtime.readImport({ archive: exported.archive });
        const workbook = preview.workbook as { workbookId: string; name: string; connections: { connectionId: string }[] };
        expect(workbook.workbookId).not.toBe(WB);
        expect(workbook.name).toBe('Sales');
        expect(preview).toMatchObject({ scriptCount: 1, attachmentCount: 1, conflict: null, questions: [], filesValid: true });

        const steps: string[] = [];
        const outcome = await runtime.commitImport(preview.importId, {}, step => steps.push(step));
        expect(outcome).toMatchObject({ workbookId: workbook.workbookId, restored: true, results: null });
        expect(steps.at(-1)).toBe('open');
        expect(storage.scripts.get(workbook.workbookId)).toEqual(new Map([['a.sql', 'select 1']]));
        expect(storage.dataFiles.get(workbook.workbookId)).toEqual(new Map([['data.parquet', new Uint8Array([1, 2, 3])]]));
        // The runtime restored the workbook
        expect(runtime.views('workbook', [workbook.workbookId])[0]).toMatchObject({ name: 'Sales' });
        platform.handles.release(exported.archive);
        runtime.free();
    });

    it('import a file in a drive, link it and replace the workbook that is saved to it', async () => {
        const { runtime, storage } = createRuntime();
        const file = (revision: string) => ({ provider: 'google', fileId: 'f', revision });
        const linkOf = (id: string) => (storage.workbooks.get(id) as { metadata: { drive?: unknown } }).metadata.drive;
        expect(runtime.driveFile(file('1'))).toEqual({ workbookId: null, changed: false });

        const preview = await runtime.readImport({ archive: (await runtime.exportWorkbook(WB, {})).archive, drive: file('1') });
        const { workbookId } = await runtime.commitImport(preview.importId, {}, null);
        expect(linkOf(workbookId)).toEqual(file('1'));
        expect(runtime.driveFile(file('1'))).toEqual({ workbookId, changed: false });
        expect(runtime.driveFile(file('2'))).toEqual({ workbookId, changed: true });

        // An archive with another id that comes from the same file replaces the workbook of the file
        const newer = await runtime.readImport({ archive: (await runtime.exportWorkbook(WB, {})).archive, drive: file('2') });
        expect(newer.conflict?.workbookId).toBe(workbookId);
        runtime.dropImport(newer.importId);

        // A save moves the link, neither an export nor a duplicate carries it
        runtime.dispatch({ workbook: workbookId }, { kind: 'setDriveLink', value: { link: file('3') } });
        await runtime.storage({ kind: 'flush' });
        expect(linkOf(workbookId)).toEqual(file('3'));
        const exported = await runtime.exportWorkbook(workbookId, { preserveUuids: true });
        const again = await runtime.readImport({ archive: exported.archive });
        expect((again.workbook as { metadata: object }).metadata).not.toHaveProperty('drive');
        expect(linkOf(await runtime.duplicateWorkbook(workbookId))).toBeUndefined();
        runtime.free();
    });

    it('link a connection as an archive in the parameter zip', async () => {
        const { runtime } = createRuntime();
        const preview = await runtime.readImport({ archive: (await runtime.exportWorkbook(WB, {})).archive });
        const { connections } = preview.workbook as { connections: { connectionId: string }[] };
        await runtime.commitImport(preview.importId, {}, null);
        const link = await runtime.exportConnection(connections[0].connectionId, { linkBase: 'https://app.dashql.app' });
        expect(link).toBe('https://app.dashql.app/?zip=YXJjaGl2ZQ');
        runtime.free();
    });

    it('open an archive into a runtime without storage, which keeps nothing and refuses what needs files', async () => {
        // A workbook without attachments, exported from a runtime with storage
        const storage = new MemoryStorage();
        storage.workbooks.set(WB, {
            formatVersion: 11, workbookId: WB, name: 'Sales', connections: [{ connectionId: CONNECTION, params: TRINO }],
            scripts: [{ name: 'a.sql', connectionId: CONNECTION }], attachments: [], metadata: {},
        });
        storage.scripts.set(WB, new Map([['a.sql', 'select 1']]));
        storage.order.push(WB);
        const source = testPlatform(storage);
        const sourceRuntime = dql!.createRuntime({ ...source.platform, archives: testArchives(source.platform.handles) });
        sourceRuntime.runCatalogLoader(false);
        const exported = await sourceRuntime.exportWorkbook(WB, {});
        const archive = source.platform.handles.get(exported.archive);
        sourceRuntime.free();

        // The runtime of an embed without storage
        const bare = testPlatform();
        const platform = { ...bare.platform, storage: null, archives: testArchives(bare.platform.handles) };
        const runtime = dql!.createRuntime(platform);
        runtime.runCatalogLoader(false);
        const preview = await runtime.readImport({ archive: platform.handles.register(archive) });
        const steps: string[] = [];
        const outcome = await runtime.commitImport(preview.importId, {}, step => steps.push(step));
        const workbookId = (preview.workbook as { workbookId: string }).workbookId;
        expect(outcome).toMatchObject({ workbookId, restored: true });
        // Without storage there are no scripts and attachments to write
        expect(steps.at(-1)).toBe('open');
        expect(steps).not.toContain('scripts');
        const view = runtime.views('workbook', [workbookId])[0] as dashql.WorkbookView;
        expect(view).toMatchObject({ name: 'Sales', scriptOrder: ['a.sql'] });

        // A change of a script applies and is kept nowhere, no write fails
        const scriptKey = view.scriptKeys[0];
        expect(runtime.dispatch({ workbook: workbookId }, { kind: 'setScriptText', value: { scriptKey, text: 'select 2' } })).toMatchObject({ ok: true, changed: true });
        await runtime.storage({ kind: 'flush' });
        expect(await runtime.storage({ kind: 'flushWorkbook', workbookId })).toBe(true);
        expect(runtime.views('storage', ['root'])[0]).toMatchObject({ failedWrites: [] });
        expect(bare.logs.filter(line => line.startsWith('warn') || line.startsWith('error'))).toEqual([]);

        // What needs files is refused
        expect(() => runtime.attachFiles(workbookId, [])).toThrow('the runtime keeps no files');
        await expect(runtime.exportWorkbook(workbookId, {})).rejects.toThrow('the runtime keeps no files');
        runtime.free();
    });

    it('open a workbook with an attachment into a runtime without storage, which keeps its file until the workbook goes', async () => {
        const { runtime: sourceRuntime, platform: sourcePlatform } = createRuntime();
        const exported = await sourceRuntime.exportWorkbook(WB, {});
        const archive = sourcePlatform.handles.get(exported.archive);
        sourceRuntime.free();
        const bare = testPlatform();
        const platform = { ...bare.platform, storage: null, archives: testArchives(bare.platform.handles) };
        const runtime = dql!.createRuntime(platform);
        runtime.runCatalogLoader(false);
        const preview = await runtime.readImport({ archive: platform.handles.register(archive) });
        const outcome = await runtime.commitImport(preview.importId, {}, null);
        const view = runtime.views('workbook', [outcome.workbookId])[0] as dashql.WorkbookView;
        expect(view.attachments?.map(attachment => [attachment.fileName, attachment.sizeBytes])).toEqual([['data.parquet', 3]]);
        // The import let go of its files, the workbook keeps its own handle of the attachment
        const kept = [...bare.handleObjects()].filter(object => object instanceof Uint8Array);
        expect(kept).toEqual([new Uint8Array([1, 2, 3])]);
        runtime.dispatch('app', { kind: 'deleteWorkbook', value: { workbookId: outcome.workbookId } });
        expect([...bare.handleObjects()].filter(object => object instanceof Uint8Array)).toEqual([]);
        runtime.free();
    });

    it('ask about connections that describe the same database and replace a registered workbook', async () => {
        const { runtime, storage } = createRuntime();
        storage.connections = [{ id: EXISTING, params: TRINO, name: 'Warehouse' }];
        const exported = await runtime.exportWorkbook(WB, { preserveUuids: true });

        const preview = await runtime.readImport({ archive: exported.archive });
        expect(preview.conflict).toMatchObject({ workbookId: WB });
        expect(preview.questions).toEqual([
            expect.objectContaining({ connectionId: CONNECTION, candidates: [expect.objectContaining({ id: EXISTING, name: 'Warehouse' })] }),
        ]);
        // An import without an answer to the conflict fails, nothing is written
        await expect(runtime.commitImport(preview.importId, {}, null)).rejects.toThrow(/added meanwhile/);

        const again = await runtime.readImport({ archive: exported.archive });
        const outcome = await runtime.commitImport(again.importId, {
            conflict: 'replace',
            connections: { [CONNECTION]: { kind: 'link', connectionId: EXISTING } },
        }, null);
        // A replacement is not restored, the app reloads
        expect(outcome).toMatchObject({ workbookId: WB, restored: false });
        const written = storage.workbooks.get(WB) as { connections: { connectionId: string }[]; scripts: { connectionId: string }[] };
        expect(written.connections.map(connection => connection.connectionId)).toEqual([EXISTING]);
        expect(written.scripts.map(script => script.connectionId)).toEqual([EXISTING]);
        // The staged copy is gone
        expect(storage.order).toEqual([WB]);

        // Create New gives the copy a fresh id and a name of its own
        const copy = await runtime.readImport({ archive: exported.archive });
        const created = await runtime.commitImport(copy.importId, { conflict: 'create-new' }, null);
        expect(created.workbookId).not.toBe(WB);
        expect(storage.workbooks.get(created.workbookId)).toMatchObject({ name: 'Sales (copy)' });
        runtime.free();
    });

    it('find the registered workbook of an import whatever the case of its id', async () => {
        const { runtime, storage } = createRuntime();
        const exported = await runtime.exportWorkbook(WB, { preserveUuids: true });
        // The workbook tree spells the id in upper case, the conflict keeps its spelling
        storage.order.splice(0, storage.order.length, WB.toUpperCase());
        const preview = await runtime.readImport({ archive: exported.archive });
        expect(preview.conflict).toMatchObject({ workbookId: WB.toUpperCase() });
        runtime.dropImport(preview.importId);
        runtime.free();
    });

    it('write the pending writes of a replaced workbook first and discard the later ones', async () => {
        const { runtime, storage, clock } = createRuntime();
        const exported = await runtime.exportWorkbook(WB, { preserveUuids: true });
        // The workbook is registered and has an edit that waits for its debounce
        await runtime.restore(null);
        const scriptKey = (runtime.views('workbook', [WB])[0] as { scriptKeys: number[] }).scriptKeys[0];
        expect(runtime.dispatch({ workbook: WB }, { kind: 'setScriptText', value: { scriptKey, text: 'select 42' } }).changed).toBe(true);
        expect(storage.scripts.get(WB)?.get('a.sql')).toBe('select 1');

        // The writes of the script in order; an edit while the replacement writes is held
        const writes: string[] = [];
        let laterEdit: dashql.DispatchOutcome | null = null;
        const saveScript = storage.saveScript;
        storage.saveScript = async (workbookId, fileName, text) => {
            if (workbookId === WB && fileName === 'a.sql') {
                writes.push(text);
                if (text === 'select 1' && laterEdit == null) {
                    laterEdit = runtime.dispatch({ workbook: WB }, { kind: 'setScriptText', value: { scriptKey, text: 'select 43' } });
                }
            }
            await saveScript(workbookId, fileName, text);
        };
        const preview = await runtime.readImport({ archive: exported.archive });
        const outcome = await runtime.commitImport(preview.importId, { conflict: 'replace' }, null);
        expect(outcome).toMatchObject({ workbookId: WB, restored: false });

        // The pending edit reached the storage before the replacement wrote the script of the import
        expect(writes.slice(0, 2)).toEqual(['select 42', 'select 1']);
        expect(laterEdit).toMatchObject({ ok: true, changed: true });
        // The edit during the replacement belongs to the replaced version, it is discarded
        await runtime.storage({ kind: 'flush', closing: true });
        expect(writes).not.toContain('select 43');
        // Until the app reloads, the workbook of the runtime is the replaced version: an edit after the import is never
        // written, not even when the page hides
        expect(runtime.dispatch({ workbook: WB }, { kind: 'setScriptText', value: { scriptKey, text: 'select 44' } }).changed).toBe(true);
        await clock.elapse();
        await runtime.storage({ kind: 'flush', closing: true });
        expect(writes).not.toContain('select 44');
        expect(storage.scripts.get(WB)?.get('a.sql')).toBe('select 1');
        runtime.free();
    });

    it('roll back the replacement of a workbook that the format can no longer read', async () => {
        const { runtime, storage } = createRuntime();
        const exported = await runtime.exportWorkbook(WB, { preserveUuids: true });
        // A newer version of the app wrote the registered workbook, the import is its recovery
        const newer = { ...(structuredClone(storage.workbooks.get(WB)) as object), formatVersion: 99, future: 'kept' };
        storage.workbooks.set(WB, newer);

        // The first write of a script of the target fails, after its files were copied aside and removed
        const saveScript = storage.saveScript;
        let failed = false;
        storage.saveScript = async (workbookId, fileName, text) => {
            if (workbookId === WB && !failed) {
                failed = true;
                throw new Error('disk full');
            }
            await saveScript(workbookId, fileName, text);
        };
        const preview = await runtime.readImport({ archive: exported.archive });
        await expect(runtime.commitImport(preview.importId, { conflict: 'replace' }, null)).rejects.toThrow(/disk full/);
        expect(failed).toBe(true);

        // The files of the newer version are back as they were, the staged copies are gone
        expect(storage.workbooks.get(WB)).toEqual(newer);
        expect(storage.scripts.get(WB)).toEqual(new Map([['a.sql', 'select 1']]));
        expect(storage.dataFiles.get(WB)).toEqual(new Map([['data.parquet', new Uint8Array([1, 2, 3])]]));
        expect(storage.order).toEqual([WB]);
        expect([...storage.workbooks.keys()]).toEqual([WB]);
        runtime.free();
    });

    it('import a workbook whose catalogs can not be seeded', async () => {
        const { runtime, storage } = createRuntime();
        storage.connectionFiles.set(`${CONNECTION}/dashql-catalog-relations.sql`, 'CREATE TABLE db.public.t (id integer);');
        const exported = await runtime.exportWorkbook(WB, { preserveUuids: true, withCatalog: true });
        storage.connectionFiles.clear();
        // The catalogs are a cache of the connections, a failure to seed them leaves the import alone
        storage.saveConnectionFile = async () => { throw new Error('quota exceeded'); };
        const preview = await runtime.readImport({ archive: exported.archive });
        const outcome = await runtime.commitImport(preview.importId, { conflict: 'replace' }, null);
        expect(outcome).toMatchObject({ workbookId: WB, restored: false });
        expect(storage.scripts.get(WB)).toEqual(new Map([['a.sql', 'select 1']]));
        expect(storage.order).toEqual([WB]);
        runtime.free();
    });

    it('roll back a replacement whose write fails in the middle', async () => {
        const { runtime, storage } = createRuntime();
        const exported = await runtime.exportWorkbook(WB, { preserveUuids: true });
        // The registered workbook changed since the export
        storage.scripts.set(WB, new Map([['a.sql', 'select 2']]));
        const registered = structuredClone(storage.workbooks.get(WB));

        // The first write of a script of the target fails, after the staged copy was verified and the files of the
        // target were removed
        const saveScript = storage.saveScript;
        let failed = false;
        storage.saveScript = async (workbookId, fileName, text) => {
            if (workbookId === WB && !failed) {
                failed = true;
                throw new Error('disk full');
            }
            await saveScript(workbookId, fileName, text);
        };
        const preview = await runtime.readImport({ archive: exported.archive });
        await expect(runtime.commitImport(preview.importId, { conflict: 'replace' }, null)).rejects.toThrow(/disk full/);
        expect(failed).toBe(true);

        // The old workbook is back and the staged copy is gone
        expect(storage.workbooks.get(WB)).toEqual(registered);
        expect(storage.scripts.get(WB)).toEqual(new Map([['a.sql', 'select 2']]));
        expect(storage.dataFiles.get(WB)).toEqual(new Map([['data.parquet', new Uint8Array([1, 2, 3])]]));
        expect(storage.order).toEqual([WB]);
        expect([...storage.workbooks.keys()]).toEqual([WB]);
        runtime.free();
    });

    it('keep the files copied aside when the rollback of a replacement fails as well', async () => {
        const { runtime, storage } = createRuntime();
        const exported = await runtime.exportWorkbook(WB, { preserveUuids: true });
        storage.scripts.set(WB, new Map([['a.sql', 'select 2']]));

        // Every write of a script of the target fails: the replacement and the rollback that writes the old files back
        const saveScript = storage.saveScript;
        storage.saveScript = async (workbookId, fileName, text) => {
            if (workbookId === WB) {
                throw new Error('disk full');
            }
            await saveScript(workbookId, fileName, text);
        };
        const preview = await runtime.readImport({ archive: exported.archive });
        await expect(runtime.commitImport(preview.importId, { conflict: 'replace' }, null)).rejects.toThrow(
            /disk full.*restoring the workbook failed as well.*disk full.*its files are kept in the workbook folder/,
        );

        // The copy aside is the only full copy of the old workbook, it stays; the staged copy is gone. Like every saved
        // workbook it is registered, the next restore shows it as a workbook of its own.
        const kept = [...storage.workbooks.keys()].filter(id => id !== WB);
        expect(kept).toHaveLength(1);
        expect(storage.scripts.get(kept[0])).toEqual(new Map([['a.sql', 'select 2']]));
        expect(storage.dataFiles.get(kept[0])).toEqual(new Map([['data.parquet', new Uint8Array([1, 2, 3])]]));
        expect(storage.order).toEqual([WB, kept[0]]);
        runtime.free();
    });

    it('read a workbook folder and drop the import', async () => {
        const { runtime, storage } = createRuntime();
        const folder: dashql.RuntimeImportFolder = {
            readText: async path => path === 'dashql-workbook.json' ? JSON.stringify(storage.workbooks.get(WB)) : null,
            scripts: async () => [{ name: 'a.sql', sql: 'select 1' }, { name: 'b.sql', sql: 'select 2' }],
            attachments: async () => [],
            metadata: { originType: 'HTTP', originalHttpUrl: 'https://example.com/dashql-workbook.json' },
        };
        const preview = await runtime.readImport({ folder });
        // A script file that the workbook file doesn't list is appended
        expect((preview.workbook as { scripts: { name: string }[] }).scripts.map(script => script.name)).toEqual(['a.sql', 'b.sql']);
        expect((preview.workbook as { metadata: unknown }).metadata).toMatchObject({ originType: 'HTTP' });
        runtime.dropImport(preview.importId);
        await expect(runtime.commitImport(preview.importId, {}, null)).rejects.toThrow(/no pending import/);
        await expect(runtime.readImport({ folder: { ...folder, readText: async () => null } })).rejects.toThrow(/Invalid workbook folder/);
        // A script file name that could leave the folder, a draft, another file or a name that differs only in case
        // never reaches the storage
        for (const [names, message] of [
            [['../x.sql'], /invalid script name \.\.\/x\.sql/],
            [['a/b.sql'], /invalid script name a\/b\.sql/],
            [['x.txt'], /invalid script name x\.txt/],
            [['dashql-draft.sql'], /invalid script name dashql-draft\.sql/],
            [['A.sql', 'a.sql'], /duplicate script a\.sql/],
        ] as const) {
            const scripts = async () => names.map(name => ({ name, sql: 'select 1' }));
            await expect(runtime.readImport({ folder: { ...folder, scripts } })).rejects.toThrow(message);
        }
        runtime.free();
    });
});

/// A runtime over the storage of `createRuntime` that moves workbooks into folders of the test, a storage in memory
/// each, and records the folders it registers
function relocatingRuntime() {
    const test = createRuntime();
    const folders = new Map<string, MemoryStorage>();
    const folderStorage = (dir: string) => {
        if (!folders.has(dir)) folders.set(dir, new MemoryStorage());
        return folders.get(dir)!;
    };
    const registered: string[][] = [];
    const { deleteWorkbookFiles } = test.storage;
    Object.assign(test.storage, {
        folderStorage,
        // The storage routes the workbook to the folder, its files go and its results stay
        registerNativeWorkbook: async (dir: string, workbookId: string) => {
            registered.push([dir, workbookId]);
            await deleteWorkbookFiles(workbookId);
        },
    });
    return { ...test, folderStorage, registered };
}

describe('The copies of stored workbooks', () => {
    it('duplicate a workbook under a new id with the connections of the workbook', async () => {
        const { runtime, storage } = createRuntime();
        const copyId = await runtime.duplicateWorkbook(WB);
        expect(copyId).not.toBe(WB);
        expect(storage.workbooks.get(copyId)).toMatchObject({
            workbookId: copyId,
            name: 'Sales (copy)',
            connections: [{ connectionId: CONNECTION }],
            scripts: [{ name: 'a.sql', connectionId: CONNECTION }],
            attachments: [{ name: 'data.parquet' }],
        });
        expect(storage.scripts.get(copyId)).toEqual(new Map([['a.sql', 'select 1']]));
        expect(storage.dataFiles.get(copyId)).toEqual(new Map([['data.parquet', new Uint8Array([1, 2, 3])]]));
        expect(storage.order).toEqual([WB, copyId]);
        // The runtime restored the copy
        expect(runtime.views('workbook', [copyId])[0]).toMatchObject({ name: 'Sales (copy)' });
        runtime.free();
    });

    it('delete a copy that does not verify', async () => {
        const { runtime, storage } = createRuntime();
        // The attachment of the copy is written short
        const saveDataFile = storage.saveDataFile;
        storage.saveDataFile = async (workbookId, name, file) => {
            await saveDataFile(workbookId, name, workbookId === WB ? file : new Uint8Array([1]));
        };
        await expect(runtime.duplicateWorkbook(WB)).rejects.toThrow(/verification failed.*the bytes of the attachment data\.parquet differ/);
        expect([...storage.workbooks.keys()]).toEqual([WB]);
        expect([...storage.dataFiles.keys()]).toEqual([WB]);
        expect(storage.order).toEqual([WB]);
        runtime.free();
    });

    it('move a workbook into a native folder, the stored results stay', async () => {
        const { runtime, storage, folderStorage, registered } = relocatingRuntime();
        await runtime.relocateWorkbook(WB, '/Users/me/sales');
        const folder = folderStorage('/Users/me/sales');
        expect(folder.workbooks.get(WB)).toMatchObject({ workbookId: WB, name: 'Sales', scripts: [{ name: 'a.sql', connectionId: CONNECTION }] });
        expect(folder.scripts.get(WB)).toEqual(new Map([['a.sql', 'select 1']]));
        expect(folder.dataFiles.get(WB)).toEqual(new Map([['data.parquet', new Uint8Array([1, 2, 3])]]));
        // The workbook tree routes the workbook to the folder, then its files go
        expect(registered).toEqual([['/Users/me/sales', WB]]);
        expect(storage.workbooks.has(WB)).toBe(false);
        expect(storage.order).toEqual([WB]);
        runtime.free();
    });

    /// Move the restored workbook into a folder and edit its script while the folder takes the copy
    async function editDuringMove(copy: (folder: MemoryStorage) => Promise<void>) {
        const test = relocatingRuntime();
        const { runtime, storage, folderStorage } = test;
        await runtime.restore(null);
        const [workbook] = runtime.views('workbook', [WB]) as { scriptKeys: number[] }[];
        const edit = (text: string) => runtime.dispatch({ workbook: WB }, { kind: 'setScriptText', value: { scriptKey: workbook.scriptKeys[0], text } });
        // The edits before the move reach the copy
        edit('select 2');
        const folder = folderStorage('/Users/me/sales');
        const saveWorkbook = folder.saveWorkbook;
        folder.saveWorkbook = async (workbookId, data) => {
            folder.saveWorkbook = saveWorkbook;
            await saveWorkbook(workbookId, data);
            expect(storage.scripts.get(WB)).toEqual(new Map([['a.sql', 'select 2']]));
            edit('select 3');
            // The page hides meanwhile, the files that are copied stay as they are
            await runtime.storage({ kind: 'flush' });
            expect(storage.scripts.get(WB)).toEqual(new Map([['a.sql', 'select 2']]));
            await copy(folder);
        };
        return { ...test, folder, move: runtime.relocateWorkbook(WB, '/Users/me/sales') };
    }

    it('write an edit of the time of a move into the native folder', async () => {
        const { runtime, storage, folder, move } = await editDuringMove(async () => { });
        // The storage routes the writes of a registered workbook to its folder
        const saveScript = storage.saveScript;
        storage.saveScript = (workbookId, fileName, text) => (storage.workbooks.has(workbookId) ? saveScript : folder.saveScript)(workbookId, fileName, text);
        await move;
        expect(folder.scripts.get(WB)).toEqual(new Map([['a.sql', 'select 3']]));
        expect(runtime.isWorkbookHeld(WB)).toBe(false);
        runtime.free();
    });

    it('write an edit of the time of a move that failed into the old files', async () => {
        const { runtime, storage, registered, move } = await editDuringMove(async () => { throw new Error('the folder is full'); });
        await expect(move).rejects.toThrow('the folder is full');
        expect(registered).toEqual([]);
        expect(runtime.isWorkbookHeld(WB)).toBe(false);
        expect(await runtime.storage({ kind: 'flushWorkbook', workbookId: WB })).toBe(true);
        expect(storage.scripts.get(WB)).toEqual(new Map([['a.sql', 'select 3']]));
        runtime.free();
    });

    it('keep an edit of the time of a move as a recovery copy when the window closes', async () => {
        const { runtime, storage, move } = await editDuringMove(async () => {
            await runtime.storage({ kind: 'flush', closing: true });
            throw new Error('the window closed');
        });
        await expect(move).rejects.toThrow('the window closed');
        expect(storage.scripts.get(WB)?.get('a (recovered).sql')).toBe('select 3');
        runtime.free();
    });

    it('move no workbook whose changes are not saved', async () => {
        const { runtime, storage, folderStorage, registered } = relocatingRuntime();
        await runtime.restore(null);
        const [workbook] = runtime.views('workbook', [WB]) as { scriptKeys: number[] }[];
        storage.saveScript = async () => { throw new Error('disk full'); };
        runtime.dispatch({ workbook: WB }, { kind: 'setScriptText', value: { scriptKey: workbook.scriptKeys[0], text: 'select 2' } });
        await expect(runtime.relocateWorkbook(WB, '/Users/me/sales')).rejects.toThrow('not saved yet, it is not moved');
        expect(folderStorage('/Users/me/sales').workbooks.size).toBe(0);
        expect(registered).toEqual([]);
        expect(runtime.isWorkbookHeld(WB)).toBe(false);
        runtime.free();
    });

    it('keep a workbook whose copy in the folder does not verify', async () => {
        const { runtime, storage, folderStorage, registered } = relocatingRuntime();
        // The folder holds another text of the script than was written
        const folder = folderStorage('/Users/me/sales');
        const saveScript = folder.saveScript;
        folder.saveScript = async (workbookId, fileName) => { await saveScript(workbookId, fileName, 'select 2'); };
        await expect(runtime.relocateWorkbook(WB, '/Users/me/sales')).rejects.toThrow(
            /verification failed.*the text of the script a\.sql differs, the workbook keeps its files in OPFS/,
        );
        expect(registered).toEqual([]);
        expect(storage.scripts.get(WB)).toEqual(new Map([['a.sql', 'select 1']]));
        expect(storage.dataFiles.get(WB)).toEqual(new Map([['data.parquet', new Uint8Array([1, 2, 3])]]));
        runtime.free();
    });

    it('move only a workbook of the origin private file system', async () => {
        const { runtime, storage, folderStorage, registered } = relocatingRuntime();
        storage.listWorkbooks = async () => [{ path: WB, storageType: 'native', nativePath: '/Users/me/old' }];
        await expect(runtime.relocateWorkbook(WB, '/Users/me/sales')).rejects.toThrow(`Workbook ${WB} is not an OPFS workbook`);
        expect(folderStorage('/Users/me/sales').workbooks.size).toBe(0);
        expect(registered).toEqual([]);
        runtime.free();
    });
});
