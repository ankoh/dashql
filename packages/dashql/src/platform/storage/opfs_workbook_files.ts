import type * as core from '../../core/index.js';
import { RESULTS_FOLDER } from '../workbook/workbook_result_files.js';
import { directoryAt, isNotFound, moveFile, removeEntry } from './directory_files.js';
import {
    type DataFile,
    type DataFileContent,
    type ScriptData,
    type WorkbookData,
    type WorkbookFiles,
    STORAGE_ATTACHMENTS_FOLDER,
    STORAGE_SCRIPTS_FOLDER,
    STORAGE_WORKBOOK_FILE,
    STORAGE_WORKBOOKS_FOLDER,
} from './storage_backend.js';

/// The files of the workbooks in the origin private file system, each workbook in its folder `workbooks/<uuid>/`. Nothing
/// outside the app changes them, so the writes ignore the stamps that they expect.
export class OPFSWorkbookFiles implements WorkbookFiles {
    /// The core decides the names of scripts and attachments
    constructor(private readonly core: core.DashQL, private readonly root: FileSystemDirectoryHandle) { }

    /// The folder of a workbook's files, e.g. "workbooks/<uuid>", or a folder in it
    private workbookPath(workbookId: string, ...folder: string[]): string[] {
        return [STORAGE_WORKBOOKS_FOLDER, workbookId, ...folder];
    }

    async loadWorkbook(workbookId: string): Promise<WorkbookData> {
        const workbookDir = await directoryAt(this.root, this.workbookPath(workbookId), false);
        if (workbookDir == null) throw new DOMException(`There is no workbook ${workbookId}`, 'NotFoundError');
        const metaFile = await workbookDir.getFileHandle(STORAGE_WORKBOOK_FILE);
        const file = await metaFile.getFile();
        const text = await file.text();
        const data: WorkbookData = JSON.parse(text);

        // workbookId is required - will throw if missing
        if (!data.workbookId) {
            throw new Error(`Workbook ${workbookId} is missing required workbookId field. Please migrate the workbook or regenerate it.`);
        }

        return data;
    }

    async saveWorkbook(workbookId: string, data: WorkbookData): Promise<void> {
        const workbookDir = await directoryAt(this.root, this.workbookPath(workbookId), true);
        const metaFile = await workbookDir.getFileHandle(STORAGE_WORKBOOK_FILE, { create: true });
        const writable = await metaFile.createWritable();
        await writable.write(JSON.stringify(data, null, 2));
        await writable.close();
    }

    /// Delete the files of a workbook, its entry in the workbook tree stays. With `keepResults` the stored results of its
    /// scripts (`results/`) stay, e.g. of a workbook that moved to a native folder: the results of a native workbook stay
    /// in the origin private file system (`workbook_results.md`).
    async deleteWorkbookFiles(workbookId: string, options: { keepResults?: boolean } = {}): Promise<void> {
        if (!options.keepResults) {
            const workbooks = await directoryAt(this.root, [STORAGE_WORKBOOKS_FOLDER], false);
            if (workbooks != null) await removeEntry(workbooks, workbookId);
            return;
        }
        const workbookDir = await directoryAt(this.root, this.workbookPath(workbookId), false);
        if (workbookDir == null) return;
        const names: string[] = [];
        for await (const [name] of workbookDir.entries()) {
            if (name !== RESULTS_FOLDER) names.push(name);
        }
        for (const name of names) {
            await removeEntry(workbookDir, name);
        }
    }

    async loadScripts(workbookId: string): Promise<ScriptData[]> {
        const scriptsDir = await directoryAt(this.root, this.workbookPath(workbookId, STORAGE_SCRIPTS_FOLDER), false);
        if (scriptsDir == null) {
            return [];
        }
        const scripts: ScriptData[] = [];

        for await (const [name, handle] of scriptsDir.entries()) {
            if (handle.kind === 'directory') {
                throw new Error(`Invalid workbook layout: nested scripts directory ${name}`);
            }
            // Other files in the folder, e.g. the draft script of an older layout, are no scripts
            if (this.core.isScriptFileName(name)) {
                const file = await (handle as FileSystemFileHandle).getFile();
                scripts.push({ name, sql: await file.text() });
            }
        }
        return scripts;
    }

    async saveScript(
        workbookId: string,
        scriptName: string,
        sql: string
    ): Promise<void> {
        const scriptsDir = await directoryAt(this.root, this.workbookPath(workbookId, STORAGE_SCRIPTS_FOLDER), true);
        const fileHandle = await scriptsDir.getFileHandle(scriptName, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(sql);
        await writable.close();
    }

    /// Delete a script, a script that is gone is deleted already: the writer retries a deletion that failed
    async deleteScript(workbookId: string, scriptName: string): Promise<void> {
        const scriptsDir = await directoryAt(this.root, this.workbookPath(workbookId, STORAGE_SCRIPTS_FOLDER), false);
        if (scriptsDir != null) await removeEntry(scriptsDir, scriptName);
    }

    async renameScript(workbookId: string, oldScriptName: string, newScriptName: string): Promise<void> {
        if (oldScriptName === newScriptName) {
            return;
        }
        // Navigate without creating anything: if the workbook or the script isn't written yet, the pending write
        // under the new name creates them, so there is nothing to move
        const scriptsDir = await directoryAt(this.root, this.workbookPath(workbookId, STORAGE_SCRIPTS_FOLDER), false);
        if (scriptsDir == null) {
            return;
        }
        try {
            await scriptsDir.getFileHandle(oldScriptName, { create: false });
        } catch (error) {
            if (isNotFound(error)) {
                return;
            }
            throw error;
        }
        await moveFile(scriptsDir, oldScriptName, scriptsDir, newScriptName);
    }

    async listDataFiles(workbookId: string): Promise<DataFile[]> {
        const dir = await directoryAt(this.root, this.workbookPath(workbookId, STORAGE_ATTACHMENTS_FOLDER), false);
        if (!dir) return [];
        const files: DataFile[] = [];
        for await (const [name, handle] of dir.entries()) {
            if (handle.kind === 'directory') throw new Error(`Invalid workbook layout: nested data directory ${name}`);
            // Other files in the folder are no attachments
            if (!this.core.isAttachmentFileName(name)) continue;
            this.core.validateDataFileName(name);
            const file = await (handle as FileSystemFileHandle).getFile();
            files.push({ name, sizeBytes: file.size, mtimeMs: file.lastModified });
        }
        return files;
    }

    async loadDataFile(workbookId: string, name: string): Promise<Uint8Array> {
        this.core.validateDataFileName(name);
        const dir = await directoryAt(this.root, this.workbookPath(workbookId, STORAGE_ATTACHMENTS_FOLDER), false);
        if (!dir) throw new Error(`Data file not found: ${name}`);
        const handle = await dir.getFileHandle(name, { create: false });
        return new Uint8Array(await (await handle.getFile()).arrayBuffer());
    }

    async saveDataFile(workbookId: string, name: string, content: DataFileContent): Promise<void> {
        this.core.validateDataFileName(name);
        const dir = await directoryAt(this.root, this.workbookPath(workbookId, STORAGE_ATTACHMENTS_FOLDER), true);
        const handle = await dir.getFileHandle(name, { create: true });
        const writable = await handle.createWritable();
        // FileSystemWritableFileStream accepts Blob directly and streams it into OPFS without
        // materializing a second full attachment buffer in the renderer.
        if (content instanceof Blob) {
            await writable.write(content);
        } else {
            const buffer = new ArrayBuffer(content.byteLength);
            new Uint8Array(buffer).set(content);
            await writable.write(buffer);
        }
        await writable.close();
    }

    async deleteDataFile(workbookId: string, name: string): Promise<void> {
        this.core.validateDataFileName(name);
        const dir = await directoryAt(this.root, this.workbookPath(workbookId, STORAGE_ATTACHMENTS_FOLDER), false);
        if (dir != null) await removeEntry(dir, name);
    }

    async renameDataFile(workbookId: string, oldName: string, newName: string): Promise<void> {
        this.core.validateDataFileName(oldName);
        this.core.validateDataFileName(newName);
        if (oldName === newName) return;
        const dir = await directoryAt(this.root, this.workbookPath(workbookId, STORAGE_ATTACHMENTS_FOLDER), false);
        if (!dir) return;
        await moveFile(dir, oldName, dir, newName);
    }
}
