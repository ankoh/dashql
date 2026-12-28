import type * as app_manifest from '@akohn/dashql-jsonschema/app_manifest.js';
import type * as app_workbook from '@akohn/dashql-jsonschema/app_workbook.js';
import type * as core from '../../core/index.js';
import type { WorkbookEntry as WorkbookTreeEntry } from './workbook_tree.js';

import type { FileStamp } from '../file_system.js';

// Storage file and folder naming conventions
export const STORAGE_MANIFEST_FILE = 'dashql-manifest.json';
export const STORAGE_WORKBOOKS_FOLDER = 'workbooks';
export const STORAGE_WORKBOOK_FILE = 'dashql-workbook.json';
export const STORAGE_SCRIPTS_FOLDER = 'scripts';
export const STORAGE_ATTACHMENTS_FOLDER = 'attachments';
/// The `.gitignore` of a native workbook folder, the runtime decides its entries (docs/design/native_file_sync.md)
export const STORAGE_GITIGNORE_FILE = '.gitignore';
export const STORAGE_SHELL_FOLDER = 'shell';
/// The folder that holds the files of the connections, e.g. `connections/<uuid>/…`
export const STORAGE_CONNECTIONS_FOLDER = 'connections';

/// The relations of the catalog, as the last catalog refresh described them
export const STORAGE_CATALOG_RELATIONS = 'dashql-catalog-relations.sql';

export interface DataFile {
    name: string;
    sizeBytes: number;
    /// The time of the last modification in milliseconds since the epoch, 0 if the storage doesn't know it
    mtimeMs?: number;
}

/// Browser-originated attachments stay as Blobs until OPFS consumes them, avoiding a renderer-memory
/// copy for large picker/drop files. Other persistence paths use bytes.
export type DataFileContent = Uint8Array | Blob;

/// The extension of attachments, e.g. for the `accept` of a file input: a workbook attaches Parquet files only, the core
/// decides the names (`isAttachmentFileName`, `validateDataFileName` of the core)
export const ATTACHMENT_EXTENSION = '.parquet';

// Re-export JSON Schema types
export type WorkbookEntry = WorkbookTreeEntry;
export type StorageManifest = app_manifest.StorageManifest;
export type AppSettings = app_manifest.AppSettings;
export type ConnectionEntry = app_manifest.ConnectionEntry;
export type WorkbookData = app_workbook.WorkbookData;
export type WorkbookScript = app_workbook.WorkbookScript;
export type WorkbookConnection = app_workbook.WorkbookConnection;
export type ConnectionParams = WorkbookConnection['params'];

/// Where the files of a workbook are
export enum StorageBackendType {
    /// Origin Private File System (browser-only)
    OPFS = 'opfs',
    /// A folder of the file system of the desktop app or of Node
    Native = 'native',
}

/// The files of a workbook as the runtime reads and writes them (`RuntimeStorage` of the core): of the workbooks in the
/// origin private file system (`OPFSWorkbookFiles`), each in the folder of its id, or of the one workbook in a native
/// folder (`NativeWorkbookFolder`), where the id only names it in errors.
///
/// The writes of the workbook file and of the scripts take what they expect on disk (`ExpectedStamp`), a folder that keeps
/// stamps resolves with the stamp of what it wrote.
export interface WorkbookFiles extends Pick<
    core.RuntimeStorage,
    'saveWorkbook' | 'saveScript' | 'deleteScript' | 'renameScript' | 'saveDataFile' | 'renameDataFile' | 'deleteDataFile'
> {
    /// The workbook file, rejects if there is none
    loadWorkbook(workbookId: string): Promise<WorkbookData>;
    /// The script files in any order: the core orders them. The order of the feed is the order of the scripts in the
    /// workbook file.
    loadScripts(workbookId: string): Promise<ScriptFile[]>;
    listDataFiles(workbookId: string): Promise<DataFile[]>;
    loadDataFile(workbookId: string, name: string): Promise<Uint8Array>;
}

/// What a write expects of the file it replaces, as the runtime recorded it: `undefined` for any file, `null` for no
/// file, else its stamp. A native folder refuses a write whose file differs (`ExternalScriptChangeError`).
export type ExpectedStamp = FileStamp | null | undefined;

/// Does the stamp of a file on disk match what a write expects?
export function matchesExpectedStamp(actual: FileStamp | null, expected: ExpectedStamp): boolean {
    if (expected === undefined) return true;
    if (actual == null || expected == null) return actual == expected;
    return actual.size === expected.size && actual.mtimeMs === expected.mtimeMs;
}

/// The folder of a workbook is gone, e.g. a native folder that was moved or deleted. A write into it fails the same way
/// until it is back, the runtime stops retrying it.
export class WorkbookFolderMissingError extends Error {
    constructor(dir: string) {
        super(`The workbook folder ${dir} is missing`);
        this.name = 'WorkbookFolderMissingError';
    }
}

/// A script file or the workbook file changed outside the app since the runtime last wrote or acknowledged it.
/// Thrown instead of overwriting the external version.
export class ExternalScriptChangeError extends Error {
    /// The workbook id
    readonly workbookId: string;
    /// The file name, a script or `dashql-workbook.json`
    readonly fileName: string;

    constructor(workbookId: string, fileName: string) {
        super(`file ${fileName} of workbook ${workbookId} changed outside the app`);
        this.name = 'ExternalScriptChangeError';
        this.workbookId = workbookId;
        this.fileName = fileName;
    }
}

// Script data represents a single SQL script
export interface ScriptFile {
    /// The script name, the file name in scripts/ (e.g. "extract.sql")
    name: string;
    /// The sql text
    sql: string;
}
