import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as core from '../../core/index.js';

import { TestAppStorage } from '../testing/test_app_storage.js';
import { OPFSWorkbookFiles } from './opfs_workbook_files.js';
import { type ConnectionEntry, STORAGE_MANIFEST_FILE, StorageBackendType } from './storage_backend.js';
import { type WorkbookTreeFolder, readWorkbookTree } from './workbook_tree.js';
import { TEST_WORKBOOK_ID, testWorkbook } from '../testing/workbook_test_backend.js';
import { OPFSDirectoryMock } from '../testing/opfs_mock.js';
import { TestLogger } from '../testing/test_logger.js';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;

/// The core that the storage asks about the names of attachments and the changes of the workbook tree
let dql: core.DashQL;
beforeAll(async () => { dql = await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED }); });

describe('AppStorage in the origin private file system', () => {
    let storage: TestAppStorage;
    let files: Map<string, string | ArrayBuffer>;
    let dirs: Set<string>;

    beforeEach(async () => {
        files = new Map();
        dirs = new Set();
        storage = new TestAppStorage(dql, new TestLogger(), files, dirs);
        await storage.initialize();
    });

    const root = () => new OPFSDirectoryMock('', files, dirs) as unknown as FileSystemDirectoryHandle;
    /// The workbook tree as it is stored, the storage keeps the same one in memory
    const storedTree = async (): Promise<WorkbookTreeFolder> => {
        const tree = await readWorkbookTree(dql, root());
        expect(storage.getWorkbookTree()).toEqual(tree);
        return tree;
    };

    it('round-trips flat scripts without an index', async () => {
        await storage.saveWorkbook(TEST_WORKBOOK_ID, testWorkbook());
        await storage.saveScript(TEST_WORKBOOK_ID, '10_last.sql', 'SELECT 10');
        await storage.saveScript(TEST_WORKBOOK_ID, '2_first.sql', 'SELECT 2');
        // The storage lists the scripts in any order, the core orders them
        expect((await storage.loadScripts(TEST_WORKBOOK_ID)).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
            { name: '10_last.sql', sql: 'SELECT 10' },
            { name: '2_first.sql', sql: 'SELECT 2' },
        ]);
        expect(files.has(`workbooks/${TEST_WORKBOOK_ID}/dashql-session-index.json`)).toBe(false);
        // The first write of the workbook file registers the workbook
        expect(await storage.listWorkbooks()).toEqual([{ path: TEST_WORKBOOK_ID, storageType: 'opfs' }]);
    });

    it('loads no scripts of a workbook without a folder', async () => {
        expect(await storage.loadScripts('ffffffff-0000-4000-8000-000000000000')).toEqual([]);
        await expect(storage.loadWorkbook('ffffffff-0000-4000-8000-000000000000')).rejects.toMatchObject({ name: 'NotFoundError' });
    });

    it('writes the workbook format of the core', () => {
        // The schema of the workbook file pins the type of the version, the tests write the version of the core
        expect(testWorkbook().formatVersion).toBe(dql.storageVersions().formatVersion);
    });

    it('loads the manifest of a workbook', async () => {
        await storage.saveWorkbook(TEST_WORKBOOK_ID, testWorkbook());
        expect(await storage.loadWorkbook(TEST_WORKBOOK_ID)).toEqual(testWorkbook());
    });

    it('rejects a workbook manifest without a workbook id', async () => {
        await storage.saveWorkbook(TEST_WORKBOOK_ID, testWorkbook());
        files.set(`workbooks/${TEST_WORKBOOK_ID}/dashql-workbook.json`, JSON.stringify({ ...testWorkbook(), workbookId: '' }));
        await expect(storage.loadWorkbook(TEST_WORKBOOK_ID)).rejects.toThrow(`Workbook ${TEST_WORKBOOK_ID} is missing required workbookId field`);
    });

    it('rejects nested entries and skips the draft script of V1 data', async () => {
        dirs.add('workbooks');
        dirs.add(`workbooks/${TEST_WORKBOOK_ID}`);
        dirs.add(`workbooks/${TEST_WORKBOOK_ID}/scripts`);
        dirs.add(`workbooks/${TEST_WORKBOOK_ID}/scripts/page`);
        await expect(storage.loadScripts(TEST_WORKBOOK_ID)).rejects.toThrow('nested scripts directory');
        dirs.delete(`workbooks/${TEST_WORKBOOK_ID}/scripts/page`);
        files.set(`workbooks/${TEST_WORKBOOK_ID}/scripts/dashql-draft.sql`, 'SELECT 1');
        files.set(`workbooks/${TEST_WORKBOOK_ID}/scripts/a.sql`, 'SELECT 2');
        expect(await storage.loadScripts(TEST_WORKBOOK_ID)).toEqual([{ name: 'a.sql', sql: 'SELECT 2' }]);
    });
    it('deletes the files of a workbook and keeps its results on request', async () => {
        await storage.saveWorkbook(TEST_WORKBOOK_ID, testWorkbook());
        await storage.upsertWorkbookEntry({ path: TEST_WORKBOOK_ID, storageType: StorageBackendType.OPFS });
        await storage.saveScript(TEST_WORKBOOK_ID, '01_query.sql', 'SELECT 1');
        await storage.saveDataFile(TEST_WORKBOOK_ID, 'a.parquet', new Uint8Array([1, 2, 3]));
        const result = `workbooks/${TEST_WORKBOOK_ID}/results/01_query.${'0'.repeat(64)}.${'0'.repeat(20)}.parquet`;
        dirs.add(`workbooks/${TEST_WORKBOOK_ID}/results`);
        files.set(result, 'parquet');

        await new OPFSWorkbookFiles(dql, root()).deleteWorkbookFiles(TEST_WORKBOOK_ID, { keepResults: true });
        expect([...files.keys()].filter(path => path.startsWith(`workbooks/${TEST_WORKBOOK_ID}/`))).toEqual([result]);
        expect([...dirs].filter(path => path.startsWith(`workbooks/${TEST_WORKBOOK_ID}/`))).toEqual([`workbooks/${TEST_WORKBOOK_ID}/results`]);
        // The registry entry stays
        expect(await storage.listWorkbooks()).toEqual([{ path: TEST_WORKBOOK_ID, storageType: 'opfs' }]);
        // A workbook without files is no error
        await new OPFSWorkbookFiles(dql, root()).deleteWorkbookFiles('99999999-0000-4000-8000-000000000000', { keepResults: true });

        await storage.deleteWorkbookFiles(TEST_WORKBOOK_ID);
        expect([...files.keys()].filter(path => path.startsWith(`workbooks/${TEST_WORKBOOK_ID}/`))).toEqual([]);
    });

    it('starts a new storage with the folder My Workbooks and keeps it deleted once', async () => {
        expect(JSON.parse(files.get('workbooktree/My Workbooks/dashql-folder.json') as string)).toEqual({ workbooks: [] });
        expect((await storedTree()).folders.map(folder => folder.name)).toEqual(['My Workbooks']);
        await storage.deleteFolder(['My Workbooks']);
        await storage.initialize();
        expect((await storedTree()).folders).toEqual([]);
    });

    it('registers new workbooks at the end of the root', async () => {
        await storage.upsertWorkbookEntry({ path: TEST_WORKBOOK_ID, storageType: StorageBackendType.OPFS });
        expect(JSON.parse(files.get('workbooktree/dashql-folder.json') as string)).toEqual({
            workbooks: [{ path: TEST_WORKBOOK_ID, storageType: 'opfs' }],
        });
        expect(JSON.parse(files.get('workbooktree/My Workbooks/dashql-folder.json') as string)).toEqual({ workbooks: [] });
        expect(files.has(STORAGE_MANIFEST_FILE)).toBe(false);
    });

    it('moves the workbooks within and across the folders of the workbook tree', async () => {
        const ids = ['a', 'b', 'c'].map(c => `${c.repeat(8)}-0000-4000-8000-000000000000`);
        for (const id of ids) await storage.upsertWorkbookEntry({ path: id, storageType: StorageBackendType.OPFS });
        await storage.moveWorkbook(ids[2], [], 0);
        expect((await storage.listWorkbooks()).map(entry => entry.path)).toEqual([ids[2], ids[0], ids[1]]);

        await storage.createFolder(['clients']);
        await storage.createFolder(['clients', 'acme']);
        await storage.moveWorkbook(ids[0], ['clients', 'acme'], 0);
        await storage.moveWorkbook(ids[1], ['clients'], 5);
        await storage.moveWorkbook(ids[2], [], 0);
        const tree = await storedTree();
        expect(tree.workbooks.map(entry => entry.path)).toEqual([ids[2]]);
        expect(tree.folders.map(folder => folder.name)).toEqual(['clients', 'My Workbooks']);
        expect(tree.folders[0].workbooks.map(entry => entry.path)).toEqual([ids[1]]);
        expect(tree.folders[0].folders[0]).toMatchObject({ name: 'acme', path: ['clients', 'acme'] });
        expect(tree.folders[0].folders[0].workbooks.map(entry => entry.path)).toEqual([ids[0]]);
        expect(tree.folders[1].workbooks).toEqual([]);
        // The subfolders of a folder come before its workbooks
        expect((await storage.listWorkbooks()).map(entry => entry.path)).toEqual([ids[0], ids[1], ids[2]]);

        // A workbook that is registered again keeps its folder
        await storage.upsertWorkbookEntry({ path: ids[0], storageType: StorageBackendType.OPFS });
        expect((await storedTree()).folders[0].folders[0].workbooks.map(entry => entry.path)).toEqual([ids[0]]);
        await expect(storage.moveWorkbook(ids[0], ['missing'], 0)).rejects.toThrow('There is no folder');
    });

    it('places a new workbook in a folder before it is registered', async () => {
        await storage.createFolder(['drafts']);
        await storage.moveWorkbook(TEST_WORKBOOK_ID, ['drafts'], 0);
        await storage.upsertWorkbookEntry({ path: TEST_WORKBOOK_ID, storageType: StorageBackendType.OPFS });
        const tree = await storedTree();
        expect(tree.folders.map(folder => [folder.name, folder.workbooks])).toEqual([
            ['drafts', [{ path: TEST_WORKBOOK_ID, storageType: 'opfs' }]],
            ['My Workbooks', []],
        ]);
    });

    it('sorts the folders by their names and validates new names', async () => {
        for (const name of ['q10', 'q2', 'Archive']) await storage.createFolder([name]);
        expect((await storedTree()).folders.map(folder => folder.name)).toEqual(['Archive', 'My Workbooks', 'q2', 'q10']);
        await expect(storage.createFolder(['archive'])).rejects.toThrow('There is already a folder');
        await expect(storage.createFolder(['a/b'])).rejects.toThrow('not a valid folder name');
        await expect(storage.createFolder(['missing', 'child'])).rejects.toThrow('There is no folder');
    });

    it('renames and moves folders with their workbooks', async () => {
        await storage.deleteFolder(['My Workbooks']);
        await storage.createFolder(['clients']);
        await storage.createFolder(['clients', 'acme']);
        await storage.createFolder(['archive']);
        await storage.upsertWorkbookEntry({ path: TEST_WORKBOOK_ID, storageType: StorageBackendType.OPFS });
        await storage.moveWorkbook(TEST_WORKBOOK_ID, ['clients', 'acme'], 0);

        await storage.moveFolder(['clients', 'acme'], ['clients'], 'Acme');
        let tree = await storedTree();
        expect(tree.folders[1].folders.map(folder => folder.name)).toEqual(['Acme']);
        expect(tree.folders[1].folders[0].workbooks.map(entry => entry.path)).toEqual([TEST_WORKBOOK_ID]);

        await storage.moveFolder(['clients'], ['archive']);
        tree = await storedTree();
        expect(tree.folders.map(folder => folder.name)).toEqual(['archive']);
        expect(tree.folders[0].folders[0].folders[0]).toMatchObject({ path: ['archive', 'clients', 'Acme'] });
        expect(await storage.listWorkbooks()).toEqual([{ path: TEST_WORKBOOK_ID, storageType: 'opfs' }]);

        await expect(storage.moveFolder(['archive'], ['archive', 'clients'])).rejects.toThrow('cannot move into itself');
        await storage.createFolder(['clients']);
        await expect(storage.moveFolder(['archive', 'clients'], [])).rejects.toThrow('There is already a folder');
    });

    it('moves the workbooks of a deleted folder to its parent', async () => {
        const ids = ['a', 'b', 'c'].map(c => `${c.repeat(8)}-0000-4000-8000-000000000000`);
        for (const id of ids) await storage.upsertWorkbookEntry({ path: id, storageType: StorageBackendType.OPFS });
        await storage.createFolder(['clients']);
        await storage.createFolder(['clients', 'acme']);
        await storage.moveWorkbook(ids[0], ['clients'], 0);
        await storage.moveWorkbook(ids[1], ['clients', 'acme'], 0);
        await storage.deleteFolder(['clients']);
        const tree = await storedTree();
        expect(tree.folders.map(folder => [folder.name, folder.workbooks])).toEqual([['My Workbooks', []]]);
        expect(tree.workbooks.map(entry => entry.path)).toEqual([ids[2], ids[1], ids[0]]);
        expect([...dirs].filter(dir => dir.startsWith('workbooktree/clients'))).toEqual([]);
    });

    it('lists a workbook that the tree registers twice where it comes first', async () => {
        dirs.add('workbooktree');
        dirs.add('workbooktree/clients');
        files.set('workbooktree/dashql-folder.json', JSON.stringify({ workbooks: [{ path: TEST_WORKBOOK_ID }] }));
        files.set('workbooktree/clients/dashql-folder.json', JSON.stringify({ workbooks: [{ path: TEST_WORKBOOK_ID }] }));
        await storage.initialize();
        expect(await storage.listWorkbooks()).toEqual([{ path: TEST_WORKBOOK_ID }]);
        expect((await storedTree()).folders[0].workbooks).toEqual([{ path: TEST_WORKBOOK_ID }]);
        // The next change of the tree drops the duplicate
        await storage.deleteWorkbook('ffffffff-0000-4000-8000-000000000000');
        expect(JSON.parse(files.get('workbooktree/dashql-folder.json') as string)).toEqual({ workbooks: [] });
    });

    it('renames scripts and skips scripts that are not written yet', async () => {
        await storage.saveWorkbook(TEST_WORKBOOK_ID, testWorkbook());
        await storage.saveScript(TEST_WORKBOOK_ID, '01_old.sql', 'SELECT 1');
        await storage.renameScript(TEST_WORKBOOK_ID, '01_old.sql', '01_old.sql');
        await storage.renameScript(TEST_WORKBOOK_ID, '01_old.sql', '02_new.sql');
        expect(await storage.loadScripts(TEST_WORKBOOK_ID)).toEqual([{ name: '02_new.sql', sql: 'SELECT 1' }]);
        await expect(storage.renameScript(TEST_WORKBOOK_ID, 'missing.sql', 'other.sql')).resolves.toBeUndefined();
        await expect(storage.renameScript('ffffffff-0000-4000-8000-000000000000', 'a.sql', 'b.sql')).resolves.toBeUndefined();
    });

    it('deletes a script that is gone without a failure, the writer retries deletions', async () => {
        await storage.saveWorkbook(TEST_WORKBOOK_ID, testWorkbook());
        await storage.saveScript(TEST_WORKBOOK_ID, '01_query.sql', 'SELECT 1');
        await storage.deleteScript(TEST_WORKBOOK_ID, '01_query.sql');
        await expect(storage.deleteScript(TEST_WORKBOOK_ID, '01_query.sql')).resolves.toBeUndefined();
        await expect(storage.deleteScript('ffffffff-0000-4000-8000-000000000000', 'a.sql')).resolves.toBeUndefined();
        expect(await storage.loadScripts(TEST_WORKBOOK_ID)).toEqual([]);
    });

    it('clears the app folders, the clouds and the workbook tree but no other storage', async () => {
        await storage.saveWorkbook(TEST_WORKBOOK_ID, testWorkbook());
        await storage.saveScript(TEST_WORKBOOK_ID, '01.sql', 'SELECT 1');
        await storage.saveConnectionFile('connection', 'dashql-catalog-relations.sql', 'CREATE TABLE t (x int);');
        files.set('other/file.txt', 'kept');
        // The database of a local cloud
        dirs.add('clouds');
        files.set('clouds/local.hyper', 'db');
        await storage.clearAllStorage();
        expect(await storage.listWorkbooks()).toEqual([]);
        expect([...files.keys()].filter(path => path.startsWith('workbooktree/'))).toEqual([]);
        expect([...files.keys()].filter(path => path.startsWith('workbooks/') || path.startsWith('connections/'))).toEqual([]);
        expect(dirs.has('connections/connection')).toBe(false);
        expect(files.has('clouds/local.hyper')).toBe(false);
        expect(files.get('other/file.txt')).toBe('kept');
    });

    it('preserves binary data through rename fallback and deletion', async () => {
        const bytes = new Uint8Array([0, 255, 128, 195, 40]);
        await storage.saveDataFile(TEST_WORKBOOK_ID, 'payload.parquet', bytes);
        expect((await storage.listDataFiles(TEST_WORKBOOK_ID)).map(({ name, sizeBytes }) => ({ name, sizeBytes }))).toEqual([{ name: 'payload.parquet', sizeBytes: 5 }]);
        expect(await storage.loadDataFile(TEST_WORKBOOK_ID, 'payload.parquet')).toEqual(bytes);
        await storage.renameDataFile(TEST_WORKBOOK_ID, 'payload.parquet', 'renamed.parquet');
        expect(await storage.loadDataFile(TEST_WORKBOOK_ID, 'renamed.parquet')).toEqual(bytes);
        await storage.deleteDataFile(TEST_WORKBOOK_ID, 'renamed.parquet');
        expect(await storage.listDataFiles(TEST_WORKBOOK_ID)).toEqual([]);
        await expect(storage.saveDataFile(TEST_WORKBOOK_ID, 'bad\\name', bytes)).rejects.toThrow('basename');
    });
    it('deletes the folder of a connection with its files', async () => {
        await storage.saveConnectionFile('connection', 'dashql-catalog-relations.sql', 'CREATE TABLE t (x int);');
        expect(dirs.has('connections/connection')).toBe(true);
        await storage.deleteConnectionFiles('connection');
        expect(dirs.has('connections/connection')).toBe(false);
        expect(await storage.loadConnectionFile('connection', 'dashql-catalog-relations.sql')).toBeNull();
        await storage.deleteConnectionFiles('connection');
    });
    it('round-trips the SQL keyword case preference in the app manifest', async () => {
        await storage.saveAppSettings({ keywordCase: 'upper' });
        expect(await storage.loadAppSettings()).toEqual({ keywordCase: 'upper' });
        expect(JSON.parse(files.get(STORAGE_MANIFEST_FILE)! as string).appSettings.keywordCase).toBe('upper');
    });

    it('round-trips the narrow screen layout override in the app manifest', async () => {
        await storage.saveAppSettings({ narrowScreenLayout: true });
        expect(await storage.loadAppSettings()).toEqual({ narrowScreenLayout: true });
        expect(JSON.parse(files.get(STORAGE_MANIFEST_FILE)! as string).appSettings.narrowScreenLayout).toBe(true);
        await storage.saveAppSettings({ narrowScreenLayout: false });
        expect(await storage.loadAppSettings()).toEqual({ narrowScreenLayout: false });
    });

    it('keeps the storage version of the manifest, the migration stamps it', async () => {
        files.set(STORAGE_MANIFEST_FILE, JSON.stringify({ storageVersion: 7 }));
        await storage.saveAppSettings({ keywordCase: 'upper' });
        expect(JSON.parse(files.get(STORAGE_MANIFEST_FILE)! as string).storageVersion).toBe(7);
    });

    it('updates the connections of the manifest one after the other, none are null', async () => {
        const seen: (string[] | null)[] = [];
        const add = (id: string) => storage.updateConnections(connections => {
            seen.push(connections?.map(entry => entry.id) ?? null);
            return [...connections ?? [], { id, params: { hyper: {} } } as ConnectionEntry];
        });
        expect(await storage.loadManifestConnections()).toBeNull();
        await Promise.all([add('a'), storage.saveAppSettings({ keywordCase: 'upper' }), add('b')]);
        expect(seen).toEqual([null, ['a']]);
        // An update without a change writes nothing
        const written = files.get(STORAGE_MANIFEST_FILE);
        await storage.updateConnections(() => null);
        expect(files.get(STORAGE_MANIFEST_FILE)).toBe(written);
        expect((await storage.loadManifestConnections())?.map(entry => entry.id)).toEqual(['a', 'b']);
        expect(await storage.loadAppSettings()).toEqual({ keywordCase: 'upper' });
    });
});
