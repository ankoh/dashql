import type * as core from '../../core/index.js';
import { copyDirectory, isNotFound } from './directory_files.js';
import { OPFS_WORKBOOK_TREE_LOCK, withLock } from './storage_locks.js';
import {
    INITIAL_WORKBOOK_FOLDER,
    STORAGE_FOLDER_FILE,
    STORAGE_WORKBOOK_TREE_FOLDER,
    type WorkbookEntry,
    type WorkbookTreeChange,
    type WorkbookTreeFolder,
    changeWorkbookTree,
    flattenWorkbookTree,
    folderAt,
    isFolderPathWithin,
    readWorkbookTree,
    sameFolderPath,
} from './workbook_tree.js';

/// The workbook tree as it is stored in the origin private file system (`workbooktree/`): it registers every workbook,
/// wherever its files are, and holds the folders of the sidebar. A path of a folder is the names from the root, the root
/// is the empty path. The changes run exclusively across the tabs of the app.
export class OPFSWorkbookTree {
    /// The core decides the names of folders and how a change of the workbooks changes the folder files
    constructor(private readonly core: core.DashQL, private readonly root: FileSystemDirectoryHandle) { }

    /// A storage without a workbook tree starts with the folder My Workbooks.
    /// The tree is only created once, a deleted folder stays deleted.
    async create(): Promise<void> {
        await withLock(OPFS_WORKBOOK_TREE_LOCK, async () => {
            try {
                await this.root.getDirectoryHandle(STORAGE_WORKBOOK_TREE_FOLDER, { create: false });
            } catch (error) {
                if (!isNotFound(error)) throw error;
                await this.writeFolderFile([], []);
                await this.writeFolderFile(INITIAL_WORKBOOK_FOLDER, []);
            }
        });
    }

    /// Load the workbook tree. A workbook that the tree registers twice is listed where it comes first.
    async load(): Promise<WorkbookTreeFolder> {
        return await withLock(OPFS_WORKBOOK_TREE_LOCK, async () => await this.readTree(false));
    }

    /// Change the workbooks of the tree exclusively. The core returns the folder files that change in the order to write
    /// them: the folders that gain workbooks first, an interruption duplicates a workbook instead of losing it, and the
    /// next change drops the duplicates. No file of a workbook changes. We never re-sort.
    async change(change: WorkbookTreeChange): Promise<void> {
        await withLock(OPFS_WORKBOOK_TREE_LOCK, async () => {
            const { writes } = changeWorkbookTree(this.core, await this.readTree(), change);
            for (const write of writes) {
                await this.writeFolderText(write.path, write.text);
            }
        });
    }

    /// Create a folder, its parent must exist
    async createFolder(path: string[]): Promise<void> {
        await withLock(OPFS_WORKBOOK_TREE_LOCK, async () => {
            const tree = await this.readTree();
            const name = path[path.length - 1];
            const parent = folderAt(tree, path.slice(0, -1));
            if (name == null || parent == null) {
                throw new Error(`There is no folder ${path.slice(0, -1).join('/')}`);
            }
            const error = this.core.folderNameError(name, parent.folders.map(folder => folder.name));
            if (error != null) throw new Error(error);
            await this.writeFolderFile(path, []);
        });
    }

    /// Move a folder into another folder under a name, its workbooks and subfolders move with it.
    /// Renaming a folder moves it within its parent.
    async moveFolder(path: string[], parentPath: string[], name: string = path[path.length - 1] ?? ''): Promise<void> {
        await withLock(OPFS_WORKBOOK_TREE_LOCK, async () => {
            const tree = await this.readTree();
            const parent = folderAt(tree, parentPath);
            if (path.length === 0 || folderAt(tree, path) == null) {
                throw new Error(`There is no folder ${path.join('/')}`);
            }
            if (parent == null) {
                throw new Error(`There is no folder ${parentPath.join('/')}`);
            }
            if (isFolderPathWithin(parentPath, path)) {
                throw new Error('A folder cannot move into itself');
            }
            const sameParent = sameFolderPath(parentPath, path.slice(0, -1));
            const oldName = path[path.length - 1];
            if (sameParent && name === oldName) return;
            const siblings = parent.folders.map(folder => folder.name)
                .filter(sibling => !(sameParent && sibling === oldName));
            const error = this.core.folderNameError(name, siblings);
            if (error != null) throw new Error(error);
            if (sameParent && name.toLowerCase() === oldName.toLowerCase()) {
                // A file system that ignores the case would copy the folder onto itself, the move takes a detour
                const detour = `${name}.${crypto.randomUUID()}`;
                await this.copyFolderUnlocked(path, parentPath, detour);
                await this.copyFolderUnlocked([...parentPath, detour], parentPath, name);
                return;
            }
            await this.copyFolderUnlocked(path, parentPath, name);
        });
    }

    /// Delete a folder. Its workbooks and the workbooks of its subfolders move to the parent folder, no
    /// workbook is deleted.
    async deleteFolder(path: string[]): Promise<void> {
        await withLock(OPFS_WORKBOOK_TREE_LOCK, async () => {
            const tree = await this.readTree(false);
            const folder = folderAt(tree, path);
            if (path.length === 0 || folder == null) {
                throw new Error(`There is no folder ${path.join('/')}`);
            }
            const parentPath = path.slice(0, -1);
            const parent = folderAt(tree, parentPath)!;
            // The parent registers the workbooks before the folder goes away, an interruption leaves duplicates
            const moved = flattenWorkbookTree(folder);
            if (moved.length > 0) {
                await this.writeFolderFile(parentPath, [...parent.workbooks, ...moved]);
            }
            const parentDir = await this.folderDir(parentPath, false);
            await parentDir.removeEntry(path[path.length - 1], { recursive: true });
        });
    }

    /// Remove the tree with its folders
    async clear(): Promise<void> {
        await withLock(OPFS_WORKBOOK_TREE_LOCK, () => this.root.removeEntry(STORAGE_WORKBOOK_TREE_FOLDER, { recursive: true }));
    }

    /// Read the workbook tree, as it is stored with the workbooks that it registers twice (`stored`) or with each one where
    /// it comes first
    private readTree(stored: boolean = true): Promise<WorkbookTreeFolder> {
        return readWorkbookTree(this.core, this.root, stored);
    }

    /// The directory of a folder of the workbook tree
    private async folderDir(path: readonly string[], create: boolean): Promise<FileSystemDirectoryHandle> {
        let dir = await this.root.getDirectoryHandle(STORAGE_WORKBOOK_TREE_FOLDER, { create });
        for (const name of path) {
            dir = await dir.getDirectoryHandle(name, { create });
        }
        return dir;
    }

    /// Write the folder file of a folder, the folder is created when missing
    private async writeFolderFile(path: readonly string[], workbooks: WorkbookEntry[]): Promise<void> {
        await this.writeFolderText(path, JSON.stringify({ workbooks }, null, 2));
    }

    /// Write the text of the folder file of a folder, the folder is created when missing
    private async writeFolderText(path: readonly string[], text: string): Promise<void> {
        const dir = await this.folderDir(path, true);
        const writable = await (await dir.getFileHandle(STORAGE_FOLDER_FILE, { create: true })).createWritable();
        await writable.write(text);
        await writable.close();
    }

    /// Copy a folder into a parent under a name, then remove the original. The copy comes first, an
    /// interruption leaves both folders and the workbooks are listed where they come first.
    /// The tree holds small folder files only, so a copy is cheap and works in every browser.
    private async copyFolderUnlocked(path: readonly string[], parentPath: readonly string[], name: string): Promise<void> {
        const source = await this.folderDir(path, false);
        const target = await (await this.folderDir(parentPath, true)).getDirectoryHandle(name, { create: true });
        await copyDirectory(source, target);
        const sourceParent = await this.folderDir(path.slice(0, -1), false);
        await sourceParent.removeEntry(path[path.length - 1], { recursive: true });
    }
}
