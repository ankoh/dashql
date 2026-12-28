import {
    type DataFile,
    type DataFileContent,
    type ExpectedStamp,
    type ScriptFile,
    type WorkbookData,
    type WorkbookFiles,
    ExternalScriptChangeError,
    STORAGE_ATTACHMENTS_FOLDER,
    STORAGE_GITIGNORE_FILE,
    STORAGE_SCRIPTS_FOLDER,
    STORAGE_WORKBOOK_FILE,
    WorkbookFolderMissingError,
    matchesExpectedStamp,
} from './storage_backend.js';
import type * as core from '../../core/index.js';

import { joinPath, type FileStamp, type FileSystem } from '../file_system.js';

/// A file of a workbook folder with its stamp
export type NamedFileStamp = FileStamp & { name: string };

/// The scripts, the attachments and the workbook file of a workbook folder with their stamps
export interface WorkbookFolderStamps {
    scripts: NamedFileStamp[];
    attachments: NamedFileStamp[];
    /// The workbook file, null if there is none
    workbook: FileStamp | null;
}

/// A native workbook folder: the files of one workbook in a folder of a file system, the one of the desktop app or of
/// Node.
///
/// The files (`dashql-workbook.json`, `scripts/…`, `attachments/…`) are directly in the folder, it has no manifest. The id
/// of the workbook that the methods take doesn't change where a file is, the errors name it.
///
/// The folder may change outside the app. The runtime keeps the stamps of what it wrote and acknowledged and passes the
/// stamp that a write expects: the folder takes the stamp of the file and refuses the write with an
/// `ExternalScriptChangeError` when it differs, and returns the stamp of what it wrote.
export class NativeWorkbookFolder implements WorkbookFiles, core.RuntimeWorkbookFolder {
    /// The core decides the names of scripts and attachments
    constructor(
        /// The absolute directory on disk that holds the files of the workbook
        readonly dir: string,
        private readonly fs: FileSystem,
        private readonly core: core.DashQL,
    ) { }

    /// Create the folder when it is missing
    async initialize(): Promise<void> {
        if (!(await this.fs.exists(this.dir))) {
            await this.fs.mkdir(this.dir, { recursive: true });
        }
    }

    /// Resolve a relative storage path against the absolute directory using OS-correct separators. A path that could
    /// leave the folder is refused: an absolute path, an empty part, `.` or `..`, a backslash, NUL or a drive letter.
    /// The runtime checks the names of imported files before, this is the second line.
    private async abs(relative: string): Promise<string> {
        const parts = relative.split('/');
        if (parts.some(part => part.length === 0 || part === '.' || part === '..' || /[\\\0]/.test(part) || /^[A-Za-z]:/.test(part))) {
            throw new Error(`Invalid path in the workbook folder ${this.dir}: ${relative}`);
        }
        return await joinPath(this.dir, ...parts);
    }

    /// Ensure a directory (given as a relative path) exists
    private async ensureDir(relative: string): Promise<void> {
        const dir = relative.length > 0 ? await this.abs(relative) : this.dir;
        if (!(await this.fs.exists(dir))) {
            await this.fs.mkdir(dir, { recursive: true });
        }
    }

    // ---- The folder as the runtime migrates it (`RuntimeWorkbookFolder` of the core) --------------

    /// A file of the folder by its path below the folder, null if it does not exist
    async readText(path: string): Promise<string | null> {
        const file = await this.abs(path);
        return await this.fs.exists(file) ? await this.fs.readTextFile(file) : null;
    }

    /// Write a top-level file of the folder, returns its stamp: the runtime records the writes of a migration as its own
    async writeText(name: string, text: string): Promise<FileStamp> {
        await this.ensureDir('');
        return await this.fs.writeTextFile(await this.abs(name), text);
    }

    /// Remove a top-level file of the folder, a missing file is ignored
    async remove(name: string): Promise<void> {
        const path = await this.abs(name);
        if (await this.fs.exists(path)) {
            await this.fs.remove(path);
        }
    }

    // ---- The files of the workbook -----------------------------------------------------------------

    /// The runtime migrates a folder of an older version of the app before it reads the workbook file
    async loadWorkbook(_workbookId: string): Promise<WorkbookData> {
        const text = await this.readText(STORAGE_WORKBOOK_FILE);
        if (text == null) {
            throw new Error(`Missing ${STORAGE_WORKBOOK_FILE} in ${this.dir}`);
        }
        return JSON.parse(text) as WorkbookData;
    }

    async loadGitignore(_workbookId: string): Promise<string | null> {
        return await this.readText(STORAGE_GITIGNORE_FILE);
    }

    async saveGitignore(_workbookId: string, text: string): Promise<void> {
        await this.fs.writeTextFile(await this.abs(STORAGE_GITIGNORE_FILE), text);
    }

    /// Write the workbook file atomically if it is what the write expects, returns its stamp
    async saveWorkbook(workbookId: string, data: WorkbookData, expected?: ExpectedStamp): Promise<FileStamp> {
        await this.ensureDir('');
        const metaFile = await this.abs(STORAGE_WORKBOOK_FILE);
        await this.checkStamp(workbookId, STORAGE_WORKBOOK_FILE, metaFile, expected);
        return await this.fs.writeTextFile(metaFile, JSON.stringify(data, null, 2));
    }

    /// The script files of the folder. A folder in `scripts/`, the draft script of an older layout and
    /// other files are no scripts of the workbook, they are left alone.
    async loadScripts(_workbookId: string): Promise<ScriptFile[]> {
        const scriptsDir = await this.abs(STORAGE_SCRIPTS_FOLDER);
        if (!(await this.fs.exists(scriptsDir))) {
            return [];
        }
        const entries = await this.fs.readDir(scriptsDir);
        const scripts: ScriptFile[] = [];
        for (const entry of entries) {
            if (!entry.isFile || !this.core.isScriptFileName(entry.name)) {
                continue;
            }
            const sql = await this.fs.readTextFile(await this.abs(`${STORAGE_SCRIPTS_FOLDER}/${entry.name}`));
            scripts.push({ name: entry.name, sql });
        }
        return scripts;
    }

    async saveScript(workbookId: string, scriptName: string, sql: string, expected?: ExpectedStamp): Promise<FileStamp> {
        await this.ensureScriptsDir();
        const scriptFile = await this.abs(`${STORAGE_SCRIPTS_FOLDER}/${scriptName}`);
        await this.checkStamp(workbookId, scriptName, scriptFile, expected);
        return await this.fs.writeTextFile(scriptFile, sql);
    }

    async deleteScript(workbookId: string, scriptName: string, expected?: ExpectedStamp): Promise<void> {
        const scriptFile = await this.abs(`${STORAGE_SCRIPTS_FOLDER}/${scriptName}`);
        await this.checkStamp(workbookId, scriptName, scriptFile, expected);
        if (await this.fs.exists(scriptFile)) {
            await this.fs.remove(scriptFile);
        }
    }

    async renameScript(workbookId: string, oldScriptName: string, newScriptName: string, expectedFrom?: ExpectedStamp, expectedTo?: ExpectedStamp): Promise<void> {
        if (oldScriptName === newScriptName) {
            return;
        }
        const oldFile = await this.abs(`${STORAGE_SCRIPTS_FOLDER}/${oldScriptName}`);
        const newFile = await this.abs(`${STORAGE_SCRIPTS_FOLDER}/${newScriptName}`);
        // The rename must neither move an external version nor replace an external file
        await this.checkStamp(workbookId, oldScriptName, oldFile, expectedFrom);
        await this.checkStamp(workbookId, newScriptName, newFile, expectedTo);
        // A missing source means the script hasn't been flushed yet; the pending write under the new
        // name will create it, so there is nothing to move here.
        if (!(await this.fs.exists(oldFile))) {
            return;
        }
        // Atomic file rename, the file keeps its stamp
        await this.fs.rename(oldFile, newFile);
    }

    /// The scripts folder of the workbook, created when missing. A missing workbook folder is not created again, e.g.
    /// a native folder that was moved or deleted: the write fails instead.
    private async ensureScriptsDir(): Promise<void> {
        if (!(await this.fs.exists(this.dir))) {
            throw new WorkbookFolderMissingError(this.dir);
        }
        await this.ensureDir(STORAGE_SCRIPTS_FOLDER);
    }

    /// The stamps of the files of the scripts folder, of the attachments and of the workbook file, read from two
    /// directory listings and one stamp without reading a file
    async stampFolder(): Promise<WorkbookFolderStamps> {
        const [scripts, attachments, workbook] = await Promise.all([
            this.fs.listFiles(await this.abs(STORAGE_SCRIPTS_FOLDER)),
            this.fs.listFiles(await this.abs(STORAGE_ATTACHMENTS_FOLDER)),
            this.fs.fileStamp(await this.abs(STORAGE_WORKBOOK_FILE)),
        ]);
        return {
            scripts: scripts.filter(file => this.core.isScriptFileName(file.name)),
            attachments: attachments.filter(file => this.core.isAttachmentFileName(file.name)),
            workbook,
        };
    }

    /// Fail with an `ExternalScriptChangeError` when a file is not what a write expects. Only a missing file counts as
    /// absent, any other error of the stamp fails the write.
    private async checkStamp(workbookId: string, fileName: string, path: string, expected: ExpectedStamp): Promise<void> {
        if (expected !== undefined && !matchesExpectedStamp(await this.fs.fileStamp(path), expected)) {
            throw new ExternalScriptChangeError(workbookId, fileName);
        }
    }

    async listDataFiles(_workbookId: string): Promise<DataFile[]> {
        const dir = await this.abs(STORAGE_ATTACHMENTS_FOLDER);
        if (!(await this.fs.exists(dir))) return [];
        const files: DataFile[] = [];
        for (const entry of await this.fs.readDir(dir)) {
            if (entry.isDirectory) throw new Error(`Invalid workbook layout: nested data directory ${entry.name}`);
            // Other files in the folder are no attachments
            if (entry.isFile && this.core.isAttachmentFileName(entry.name)) {
                this.core.validateDataFileName(entry.name);
                const stamp = await this.fs.fileStamp(await this.abs(`${STORAGE_ATTACHMENTS_FOLDER}/${entry.name}`));
                if (stamp != null) files.push({ name: entry.name, sizeBytes: stamp.size, mtimeMs: stamp.mtimeMs });
            }
        }
        return files;
    }

    async loadDataFile(_workbookId: string, name: string): Promise<Uint8Array> {
        this.core.validateDataFileName(name);
        return await this.fs.readFile(await this.abs(`${STORAGE_ATTACHMENTS_FOLDER}/${name}`));
    }

    async saveDataFile(workbookId: string, name: string, content: DataFileContent): Promise<void> {
        this.core.validateDataFileName(name);
        await this.ensureDir(STORAGE_ATTACHMENTS_FOLDER);
        const bytes = content instanceof Blob ? new Uint8Array(await content.arrayBuffer()) : content;
        await this.fs.writeFile(await this.abs(`${STORAGE_ATTACHMENTS_FOLDER}/${name}`), bytes);
    }

    async deleteDataFile(workbookId: string, name: string): Promise<void> {
        this.core.validateDataFileName(name);
        const path = await this.abs(`${STORAGE_ATTACHMENTS_FOLDER}/${name}`);
        if (!(await this.fs.exists(path))) return;
        await this.fs.remove(path);
    }

    async renameDataFile(workbookId: string, oldName: string, newName: string): Promise<void> {
        this.core.validateDataFileName(oldName);
        this.core.validateDataFileName(newName);
        if (oldName === newName) return;
        const oldPath = await this.abs(`${STORAGE_ATTACHMENTS_FOLDER}/${oldName}`);
        if (!(await this.fs.exists(oldPath))) return;
        await this.fs.rename(oldPath, await this.abs(`${STORAGE_ATTACHMENTS_FOLDER}/${newName}`));
    }
}
