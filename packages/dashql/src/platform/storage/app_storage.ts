import type * as core from '../../core/index.js';
import type { FileStamp } from '../file_system.js';
import type { Logger } from '../logger/logger.js';
import { NATIVE_FILE_SYSTEM } from '../native_fs.js';
import { directoryAt, isNotFound, removeEntry } from './directory_files.js';
import { NativeStorageBackend } from './native_storage_backend.js';
import { NativeWorkbookFolder } from './native_workbook_folder.js';
import { OPFSWorkbookFiles } from './opfs_workbook_files.js';
import { OPFSWorkbookTree } from './opfs_workbook_tree.js';
import {
    type AppSettings,
    type ConnectionEntry,
    type DataFile,
    type DataFileContent,
    type ExpectedStamp,
    type ScriptData,
    type StorageManifest,
    type WorkbookData,
    type WorkbookFiles,
    StorageBackendType,
    STORAGE_CONNECTIONS_FOLDER,
    STORAGE_MANIFEST_FILE,
    STORAGE_SHELL_FOLDER,
    STORAGE_WORKBOOKS_FOLDER,
} from './storage_backend.js';
import { OPFS_MANIFEST_LOCK, withLock } from './storage_locks.js';
import { type WorkbookLocation, locationFromEntry } from './workbook_locator.js';
import {
    type WorkbookEntry,
    type WorkbookTreeChange,
    type WorkbookTreeFolder,
    applyWorkbookTreeChange,
    emptyWorkbookTree,
    flattenWorkbookTree,
    folderAt,
} from './workbook_tree.js';

const LOG_CTX = 'app_storage';

/// The storage of the app in the origin private file system (docs/design/storage_layout.md): the workbook tree, which
/// registers every workbook, the manifest with the connections and the settings, the files of the connections, and the
/// files of the workbooks. A workbook of the desktop app may live in a native folder instead, the tree records it and
/// every method of a workbook goes to the files of its folder. The runtime reads and writes through it.
export class AppStorage implements core.RuntimeStorage {
    /// The workbook tree as it is stored
    private readonly storedTree: OPFSWorkbookTree;
    /// The files of the workbooks in the origin private file system, and the mirrors of the attachments of native ones
    private readonly files: OPFSWorkbookFiles;
    /// uuid -> physical location, built from the workbook tree at init and kept in sync on writes
    private readonly locations = new Map<string, WorkbookLocation>();
    /// The workbook tree, loaded at init and kept in sync on writes
    private tree: WorkbookTreeFolder = emptyWorkbookTree();
    /// The listeners of the workbook tree, e.g. the sidebars
    private readonly treeListeners = new Set<() => void>();
    /// The changes of the workbook tree that are being written
    private pendingTreeChanges = 0;
    /// Counts the changes of the workbook tree, a read of the stored tree that a change overtook is dropped
    private treeRevision = 0;
    /// The folders of the native workbooks, keyed by uuid
    private readonly nativeFolders = new Map<string, NativeWorkbookFolder>();
    /// The stamps of the native attachments that are mirrored into OPFS, keyed by workbook uuid
    private readonly mirroredAttachments = new Map<string, Map<string, FileStamp>>();
    /// The attachments of a workbook changed, set by the runtime that uses the storage: its mount looks them up again
    attachmentsChanged?: (workbookId: string) => void;

    /// The core decides the names of files and folders and how a change of the workbook tree changes it
    constructor(private readonly core: core.DashQL, private readonly root: FileSystemDirectoryHandle, private readonly logger: Logger) {
        this.storedTree = new OPFSWorkbookTree(core, root);
        this.files = new OPFSWorkbookFiles(core, root);
    }

    /// Read the workbook tree, a new storage gets one. Before anything else reads the storage.
    async initialize(): Promise<void> {
        await this.storedTree.create();
        await this.readLocations();
    }

    // ---- The workbook tree -------------------------------------------------------------------------

    /// Rebuild the workbook tree and the uuid -> location map from the OPFS workbook tree, called at init
    private async readLocations(): Promise<void> {
        const tree = await this.storedTree.load();
        this.locations.clear();
        for (const entry of flattenWorkbookTree(tree)) {
            this.locations.set(entry.path, locationFromEntry(entry));
        }
        this.setTree(tree);
    }

    /// Show a workbook tree, the listeners are told
    private setTree(tree: WorkbookTreeFolder): void {
        if (tree === this.tree) return;
        this.tree = tree;
        for (const listener of this.treeListeners) listener();
    }

    /// Listen to the changes of the workbook tree, returns the function that stops listening
    subscribeWorkbookTree(listener: () => void): () => void {
        this.treeListeners.add(listener);
        return () => { this.treeListeners.delete(listener); };
    }

    /// Apply a change to the workbook tree in memory, after it was written. A reload of the stored tree that began
    /// before it doesn't replace it.
    private applyTreeChange(change: WorkbookTreeChange): void {
        this.treeRevision += 1;
        this.setTree(applyWorkbookTreeChange(this.core, this.tree, change));
    }

    /// Change the workbook tree: the tree that the change leads to shows right away if it is known, the write follows,
    /// and once no other change is being written the tree is read as it is stored. A failed write shows the stored tree
    /// again. A change that starts during the read keeps its tree, its own read follows. The promise settles like the
    /// write, a failed read is only logged.
    private async changeTree(write: () => Promise<void>, changed: WorkbookTreeFolder | null = null): Promise<void> {
        this.treeRevision += 1;
        if (changed != null) this.setTree(changed);
        this.pendingTreeChanges += 1;
        try {
            await write();
        } finally {
            this.pendingTreeChanges -= 1;
            // An earlier write would read the tree without the changes that are still being written
            if (this.pendingTreeChanges === 0) await this.reloadTree();
        }
    }

    /// Show the workbook tree as it is stored. A tree that changed while it was read is read again, unless a change is
    /// being written: that change reads it once it is written.
    private async reloadTree(): Promise<void> {
        for (;;) {
            const revision = this.treeRevision;
            let stored: WorkbookTreeFolder;
            try {
                stored = await this.storedTree.load();
            } catch (error) {
                this.logger.warn('failed to read the workbook tree', { error: String(error) }, LOG_CTX);
                return;
            }
            if (this.pendingTreeChanges !== 0) return;
            if (this.treeRevision === revision) {
                this.setTree(stored);
                return;
            }
        }
    }

    /// The workbooks of the stored tree, in the order of the sidebar
    async listWorkbooks(): Promise<WorkbookEntry[]> {
        return flattenWorkbookTree(await this.storedTree.load());
    }

    /// Insert or replace the entry of a workbook, no file changes. A registered workbook keeps its place, a new one goes to
    /// the end of the folder (the root by default).
    async upsertWorkbookEntry(entry: WorkbookEntry, folderPath: readonly string[] = []): Promise<void> {
        await this.storedTree.change({ kind: 'upsert', entry, folderPath });
        this.locations.set(entry.path, locationFromEntry(entry));
        this.applyTreeChange({ kind: 'upsert', entry, folderPath });
    }

    /// Move a workbook to a position in a folder, the move shows right away. The index counts the workbooks of the folder
    /// without the moved one. A move into a folder that is gone fails with its write. A workbook that isn't registered yet
    /// is placed as one of the origin private file system, its first write keeps the place.
    async moveWorkbook(workbookId: string, folderPath: string[], index: number): Promise<void> {
        const moved = folderAt(this.tree, folderPath) == null
            ? null
            : applyWorkbookTreeChange(this.core, this.tree, { kind: 'move', workbookId, folderPath, index });
        await this.changeTree(() => this.storedTree.change({ kind: 'move', workbookId, folderPath, index }), moved);
    }

    /// Create a folder in an existing folder
    async createFolder(path: string[]): Promise<void> {
        await this.changeTree(() => this.storedTree.createFolder(path));
    }

    /// Move a folder into another folder under a name, its current name by default. Renaming a folder moves it within its
    /// parent.
    async moveFolder(path: string[], parentPath: string[], name?: string): Promise<void> {
        await this.changeTree(() => this.storedTree.moveFolder(path, parentPath, name));
    }

    /// Delete a folder, its workbooks move to the parent folder
    async deleteFolder(path: string[]): Promise<void> {
        await this.changeTree(() => this.storedTree.deleteFolder(path));
    }

    /// Drop the in-memory state of a workbook that is no longer registered
    private forgetWorkbook(workbookId: string): void {
        this.locations.delete(workbookId);
        this.nativeFolders.delete(workbookId);
        this.mirroredAttachments.delete(workbookId);
        this.applyTreeChange({ kind: 'remove', workbookId });
    }

    /// The workbook tree, the folders and workbooks of the sidebar
    getWorkbookTree(): WorkbookTreeFolder {
        return this.tree;
    }

    /// The user-facing workbook order (the order of the workbook tree), as workbook UUIDs.
    /// Workbooks that are routed but not yet in the tree come last.
    getWorkbookOrder(): string[] {
        const order = flattenWorkbookTree(this.tree).map(entry => entry.path);
        const listed = new Set(order);
        for (const id of this.locations.keys()) {
            if (!listed.has(id)) order.push(id);
        }
        return order;
    }

    /// The recorded location of a workbook, the origin private file system for an unknown one
    getWorkbookLocation(workbookId: string): WorkbookLocation {
        return this.locations.get(workbookId) ?? { type: StorageBackendType.OPFS };
    }

    // ---- The manifest and the connections ----------------------------------------------------------

    private async readManifest(): Promise<StorageManifest> {
        try {
            const indexFile = await this.root.getFileHandle(STORAGE_MANIFEST_FILE, { create: false });
            const file = await indexFile.getFile();
            const text = await file.text();
            const manifest: unknown = JSON.parse(text);
            if (manifest == null || typeof manifest !== 'object' || Array.isArray(manifest)) {
                throw new Error('Invalid manifest format: not a JSON object');
            }
            return manifest as StorageManifest;
        } catch (error) {
            if (isNotFound(error)) {
                return {};
            }
            throw error;
        }
    }

    /// Write the manifest. The storage is migrated at app start, the migration stamps the storage version and a write
    /// keeps the version of the manifest it read.
    private async writeManifest(manifest: StorageManifest): Promise<void> {
        const indexFile = await this.root.getFileHandle(STORAGE_MANIFEST_FILE, { create: true });
        const writable = await indexFile.createWritable();
        await writable.write(JSON.stringify(manifest, null, 2));
        await writable.close();
    }

    /// Mutate the manifest exclusively. The mutation returns false when nothing changed.
    private mutateManifest(fn: (manifest: StorageManifest) => boolean | void): Promise<void> {
        return withLock(OPFS_MANIFEST_LOCK, async () => {
            const manifest = await this.readManifest();
            if (fn(manifest) === false) {
                return;
            }
            await this.writeManifest(manifest);
        });
    }

    async loadAppSettings(): Promise<AppSettings | null> {
        return (await this.readManifest()).appSettings ?? null;
    }

    async saveAppSettings(settings: AppSettings): Promise<void> {
        await this.mutateManifest(manifest => {
            manifest.appSettings = settings;
        });
    }

    ownsConnections(): boolean {
        return true;
    }

    async loadManifestConnections(): Promise<ConnectionEntry[] | null> {
        return (await withLock(OPFS_MANIFEST_LOCK, () => this.readManifest())).connections ?? null;
    }

    /// Update the connections of the manifest exclusively. The update gets the entries, null if the manifest has none yet,
    /// and returns the new ones, null when nothing changed.
    async updateConnections(update: (connections: ConnectionEntry[] | null) => ConnectionEntry[] | null): Promise<void> {
        await this.mutateManifest(manifest => {
            const next = update(manifest.connections ?? null);
            if (next == null) {
                return false;
            }
            manifest.connections = next;
            return true;
        });
    }

    async loadConnectionFile(connectionId: string, fileName: string): Promise<string | null> {
        const dir = await directoryAt(this.root, [STORAGE_CONNECTIONS_FOLDER, connectionId], false);
        if (dir == null) return null;
        try {
            const handle = await dir.getFileHandle(fileName, { create: false });
            return await (await handle.getFile()).text();
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    async saveConnectionFile(connectionId: string, fileName: string, text: string): Promise<void> {
        const dir = await directoryAt(this.root, [STORAGE_CONNECTIONS_FOLDER, connectionId], true);
        const handle = await dir.getFileHandle(fileName, { create: true });
        const writable = await handle.createWritable();
        await writable.write(text);
        await writable.close();
    }

    async deleteConnectionFiles(connectionId: string): Promise<void> {
        const connections = await directoryAt(this.root, [STORAGE_CONNECTIONS_FOLDER], false);
        if (connections != null) await removeEntry(connections, connectionId);
    }

    // ---- Native workbook folders -------------------------------------------------------------------

    /// The folder of a workbook that lives in a native folder, null for other workbooks
    workbookFolder(workbookId: string): NativeWorkbookFolder | null {
        const location = this.getWorkbookLocation(workbookId);
        if (location.type !== StorageBackendType.Native || !location.nativePath) {
            return null;
        }
        let folder = this.nativeFolders.get(workbookId);
        if (folder === undefined) {
            folder = new NativeWorkbookFolder(location.nativePath, NATIVE_FILE_SYSTEM, this.core);
            this.nativeFolders.set(workbookId, folder);
        }
        return folder;
    }

    /// The storage of a native folder that the workbook tree doesn't route to, e.g. the folder that a workbook moves to
    /// (`relocateWorkbook` of the runtime). Reads do not create a missing folder, the first write of its workbook file
    /// does.
    folderStorage(dir: string): NativeStorageBackend {
        return new NativeStorageBackend(dir, NATIVE_FILE_SYSTEM, this.core);
    }

    /// Register a native workbook folder in place under an id. The runtime validated the folder and seeded the catalogs of
    /// its connections before, and migrates the folder of an older version and reconciles the file lists of its workbook
    /// file with its files after. A workbook of the origin private file system that the folder replaces loses its files
    /// once the folder is registered, the stored results of its scripts stay: the results of a native workbook live in the
    /// origin private file system (`workbook_results.md`).
    async registerNativeWorkbook(dir: string, workbookId: string): Promise<void> {
        const replaced = this.locations.get(workbookId);
        const native = new NativeWorkbookFolder(dir, NATIVE_FILE_SYSTEM, this.core);
        await this.upsertWorkbookEntry({
            path: workbookId,
            storageType: StorageBackendType.Native,
            nativePath: dir,
        });
        this.nativeFolders.set(workbookId, native);
        if (replaced?.type === StorageBackendType.OPFS) {
            // The workbook is the folder from here on, old files that can't be deleted don't undo that
            await this.files.deleteWorkbookFiles(workbookId, { keepResults: true }).catch((error: unknown) => {
                this.logger.warn('failed to delete the old files of a native workbook', { workbookId, error: String(error) }, LOG_CTX);
            });
        }
    }

    /// A native workbook folder as the runtime reads it for an import. The folder is only read: a folder of an older
    /// version is migrated in memory and a missing folder is not created.
    importFolder(dir: string): core.RuntimeImportFolder {
        const native = new NativeWorkbookFolder(dir, NATIVE_FILE_SYSTEM, this.core);
        const failed = (error: unknown) => new Error(`Failed to read workbook in ${dir}: ${(error as Error)?.message ?? String(error)}`);
        return {
            errorPrefix: `Invalid workbook folder ${dir}`,
            nativePath: dir,
            readText: path => native.readText(path),
            scripts: async () => {
                try {
                    return (await native.loadScripts(dir)).map(script => ({ name: script.name, sql: script.sql }));
                } catch (error) {
                    throw failed(error);
                }
            },
            attachments: async () => {
                try {
                    return await Promise.all((await native.listDataFiles(dir))
                        .map(async file => ({ name: file.name, file: await native.loadDataFile(dir, file.name) })));
                } catch (error) {
                    throw failed(error);
                }
            },
        };
    }

    /// Mirror the attachments of a native workbook into OPFS, HyperDB-WASM reads them from there.
    /// A file is copied when its stamp differs from the one it was mirrored with, so the first sync of
    /// a workbook in an app run copies every attachment and later syncs copy only the changed ones.
    private async syncNativeAttachments(workbookId: string): Promise<void> {
        const native = this.workbookFolder(workbookId);
        if (native == null) {
            return;
        }
        const files = (await native.stampFolder()).attachments;
        let mirrored = this.mirroredAttachments.get(workbookId);
        if (mirrored === undefined) {
            mirrored = new Map();
            this.mirroredAttachments.set(workbookId, mirrored);
        }
        const names = new Set<string>();
        for (const file of files) {
            this.core.validateDataFileName(file.name);
            names.add(file.name);
            const stamp = mirrored.get(file.name);
            if (stamp !== undefined && stamp.size === file.size && stamp.mtimeMs === file.mtimeMs) {
                continue;
            }
            // Forget the stamp first, a failed copy is retried by the next sync
            mirrored.delete(file.name);
            await this.files.saveDataFile(workbookId, file.name, await native.loadDataFile(workbookId, file.name));
            mirrored.set(file.name, { size: file.size, mtimeMs: file.mtimeMs });
        }
        for (const file of await this.files.listDataFiles(workbookId)) {
            if (!names.has(file.name)) {
                await this.files.deleteDataFile(workbookId, file.name);
                mirrored.delete(file.name);
            }
        }
    }

    // ---- The files of a workbook, in its native folder or in the origin private file system --------

    private filesOf(workbookId: string): WorkbookFiles {
        return this.workbookFolder(workbookId) ?? this.files;
    }

    async loadWorkbook(workbookId: string): Promise<WorkbookData> {
        const workbook = await this.filesOf(workbookId).loadWorkbook(workbookId);
        await this.syncNativeAttachments(workbookId);
        return workbook;
    }

    async saveWorkbook(workbookId: string, workbook: WorkbookData, expected?: ExpectedStamp): Promise<FileStamp | null | void> {
        const stamp = await this.filesOf(workbookId).saveWorkbook(workbookId, workbook, expected);
        // The first write of a new workbook registers it at the end of the root, or where a move placed it before
        if (!this.locations.has(workbookId)) {
            await this.upsertWorkbookEntry({ path: workbookId, storageType: StorageBackendType.OPFS });
        }
        return stamp;
    }

    /// Delete a workbook: its files in the origin private file system and its entry in the tree. The files of a native
    /// workbook stay in the folder of the user, only the mirror of its attachments in the origin private file system goes.
    async deleteWorkbook(workbookId: string): Promise<void> {
        await this.files.deleteWorkbookFiles(workbookId);
        // Also an entry without files goes
        await this.storedTree.change({ kind: 'remove', workbookId });
        this.forgetWorkbook(workbookId);
    }

    /// Delete the files of a workbook in the origin private file system, of a native workbook the mirror of its
    /// attachments: the folder of the user is never changed
    async deleteWorkbookFiles(workbookId: string): Promise<void> {
        await this.files.deleteWorkbookFiles(workbookId);
    }

    async loadGitignore(workbookId: string): Promise<string | null> {
        return await this.workbookFolder(workbookId)?.loadGitignore(workbookId) ?? null;
    }

    async saveGitignore(workbookId: string, text: string): Promise<void> {
        await this.workbookFolder(workbookId)?.saveGitignore(workbookId, text);
    }

    async loadScripts(workbookId: string): Promise<ScriptData[]> {
        return await this.filesOf(workbookId).loadScripts(workbookId);
    }

    async saveScript(workbookId: string, fileName: string, text: string, expected?: ExpectedStamp): Promise<FileStamp | null | void> {
        return await this.filesOf(workbookId).saveScript(workbookId, fileName, text, expected);
    }

    async deleteScript(workbookId: string, fileName: string, expected?: ExpectedStamp): Promise<void> {
        await this.filesOf(workbookId).deleteScript(workbookId, fileName, expected);
    }

    async renameScript(workbookId: string, from: string, to: string, expectedFrom?: ExpectedStamp, expectedTo?: ExpectedStamp): Promise<void> {
        await this.filesOf(workbookId).renameScript(workbookId, from, to, expectedFrom, expectedTo);
    }

    async listAttachments(workbookId: string): Promise<string[]> {
        return (await this.listDataFiles(workbookId)).map(file => file.name);
    }

    async listDataFiles(workbookId: string): Promise<DataFile[]> {
        return await this.filesOf(workbookId).listDataFiles(workbookId);
    }

    async loadDataFile(workbookId: string, name: string): Promise<Uint8Array> {
        return await this.filesOf(workbookId).loadDataFile(workbookId, name);
    }

    async saveDataFile(workbookId: string, name: string, content: DataFileContent): Promise<void> {
        await this.filesOf(workbookId).saveDataFile(workbookId, name, content);
        await this.syncNativeAttachments(workbookId);
    }

    async renameDataFile(workbookId: string, from: string, to: string): Promise<void> {
        await this.filesOf(workbookId).renameDataFile(workbookId, from, to);
        await this.syncNativeAttachments(workbookId);
    }

    async deleteDataFile(workbookId: string, name: string): Promise<void> {
        await this.filesOf(workbookId).deleteDataFile(workbookId, name);
        await this.syncNativeAttachments(workbookId);
    }

    // ---- All of it ---------------------------------------------------------------------------------

    /// Clear the storage: the workbook tree, the manifest but its version, and the folders of the app. Native workbooks
    /// leave the tree, the folders of the user are never deleted.
    async clearAllStorage(): Promise<void> {
        this.nativeFolders.clear();
        this.mirroredAttachments.clear();
        this.locations.clear();
        this.treeRevision += 1;
        this.setTree(emptyWorkbookTree());

        // The workbook tree goes first, the app won't try to restore workbooks even if the other cleanup fails.
        try {
            await this.storedTree.clear();
        } catch (error) {
            if (!isNotFound(error)) {
                console.warn('Failed to clear the workbook tree:', error);
            }
        }
        try {
            // The cleared storage stays at its storage version
            await withLock(OPFS_MANIFEST_LOCK, async () => {
                const storageVersion = await this.readManifest().then(manifest => manifest.storageVersion, () => undefined);
                await this.writeManifest(storageVersion == null ? {} : { storageVersion });
            });
        } catch (error) {
            console.warn('Failed to clear manifest:', error);
        }

        // Delete app-owned data folders while leaving unrelated origin storage untouched.
        // Earlier versions kept the databases of local clouds in the folder `clouds`.
        for (const folder of [STORAGE_WORKBOOKS_FOLDER, STORAGE_CONNECTIONS_FOLDER, STORAGE_SHELL_FOLDER, 'clouds']) {
            try {
                await this.root.removeEntry(folder, { recursive: true });
            } catch (error) {
                if (!isNotFound(error)) {
                    console.warn(`Failed to delete ${folder} folder:`, error);
                }
            }
        }
    }
}
