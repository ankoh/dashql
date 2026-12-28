import { DashQL } from '../../core/index.js';
import type { Logger } from '../logger/logger.js';
import { AppStorage } from '../storage/app_storage.js';
import {
    type ConnectionEntry,
    type StorageManifest,
    type WorkbookData,
    STORAGE_MANIFEST_FILE,
    STORAGE_SCRIPTS_FOLDER,
    STORAGE_WORKBOOK_FILE,
    STORAGE_WORKBOOKS_FOLDER,
} from '../storage/storage_backend.js';
import { STORAGE_WORKBOOK_TREE_FOLDER } from '../storage/workbook_tree.js';
import { OPFSDirectoryMock } from './opfs_mock.js';
import { TestLogger } from './test_logger.js';

/// The storage of the app over an origin private file system in memory, a test reads the files that it wrote. Its
/// workbook tree starts without the folder My Workbooks, a storage without files needs no `initialize`.
export class TestAppStorage extends AppStorage {
    constructor(
        /// The core of the storage, by default the one that the package instantiated
        core: DashQL = DashQL.instantiated()!,
        logger: Logger = new TestLogger(),
        /// The files by their paths
        readonly opfsFiles = new Map<string, string | ArrayBuffer>(),
        /// The paths of the directories
        readonly opfsDirs = new Set<string>([STORAGE_WORKBOOK_TREE_FOLDER]),
    ) {
        super(core, new OPFSDirectoryMock('', opfsFiles, opfsDirs) as unknown as FileSystemDirectoryHandle, logger);
    }

    /// The files at `workbooks/<workbook id>/<path>` by workbook id and path
    private *workbookFiles(): Iterable<[workbookId: string, path: string, text: string]> {
        for (const [path, text] of this.opfsFiles) {
            const [folder, workbookId, ...rest] = path.split('/');
            if (folder === STORAGE_WORKBOOKS_FOLDER && typeof text === 'string') yield [workbookId, rest.join('/'), text];
        }
    }

    /// The workbook files that are stored, by workbook id
    get workbooks(): Map<string, WorkbookData> {
        const workbooks = new Map<string, WorkbookData>();
        for (const [workbookId, path, text] of this.workbookFiles()) {
            if (path === STORAGE_WORKBOOK_FILE) workbooks.set(workbookId, JSON.parse(text));
        }
        return workbooks;
    }

    /// The texts of the scripts that are stored, by workbook id and file name
    get scripts(): Map<string, Map<string, string>> {
        const scripts = new Map<string, Map<string, string>>();
        for (const [workbookId, path, text] of this.workbookFiles()) {
            if (!path.startsWith(`${STORAGE_SCRIPTS_FOLDER}/`)) continue;
            const ofWorkbook = scripts.get(workbookId) ?? new Map<string, string>();
            scripts.set(workbookId, ofWorkbook.set(path.slice(STORAGE_SCRIPTS_FOLDER.length + 1), text));
        }
        return scripts;
    }

    /// The connections of the manifest, undefined if it has none yet
    get connections(): ConnectionEntry[] | undefined {
        return this.manifest.connections;
    }
    set connections(connections: ConnectionEntry[]) {
        this.opfsFiles.set(STORAGE_MANIFEST_FILE, JSON.stringify({ ...this.manifest, connections }));
    }

    private get manifest(): StorageManifest {
        return JSON.parse(this.opfsFiles.get(STORAGE_MANIFEST_FILE) as string | undefined ?? '{}');
    }
}
