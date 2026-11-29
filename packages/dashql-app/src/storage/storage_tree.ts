import { StorageBackendType } from '@akohn/dashql/platform/storage/storage_backend';
import { type WorkbookLocation, displayPath } from '@akohn/dashql/platform/storage/workbook_locator';
import { NATIVE_FILE_SYSTEM } from '@akohn/dashql/platform/native_fs';
import { joinPath } from '@akohn/dashql/platform/file_system';
import { isDesktopHost } from '@akohn/dashql-react/dom/app_host';
import { getOPFSRoot } from '@akohn/dashql/platform/opfs_root';

/// The kind of a directory entry
export enum StorageTreeEntryKind {
    File = 0,
    Directory = 1,
}

/// One entry of a listed directory. A listing carries names only, the metadata of a file is its stat.
export interface StorageTreeEntry {
    /// The name of the entry in its directory
    name: string;
    /// Is the entry a file or a directory?
    kind: StorageTreeEntryKind;
}

/// The metadata of a file
export interface StorageTreeFileStat {
    /// The size in bytes, null if the file could not be read
    sizeBytes: number | null;
    /// The last modification time in epoch ms, null if unknown
    modifiedMs: number | null;
    /// A short note shown instead of the size, e.g. for files that are held open by HyperDB
    note: string | null;
}

/// A folder the storage browser can list, e.g. the OPFS root or a native workbook folder
export interface StorageTreeRoot {
    /// The unique key of the root
    key: string;
    /// The label of the root
    label: string;
    /// The path of the root for display, e.g. `opfs://` or `fs:///home/me/workbook`
    displayPath: string;
    /// List the entries of a directory, given as path segments relative to the root
    list(path: readonly string[]): Promise<StorageTreeEntry[]>;
    /// Read the metadata of a file, given as path segments relative to the root
    stat(path: readonly string[]): Promise<StorageTreeFileStat>;
}

/// The key of the OPFS root
export const OPFS_TREE_ROOT_KEY = 'opfs';

/// Directories first, then a natural sort by name (e.g. "page-2" < "page-10")
export function sortStorageTreeEntries(entries: StorageTreeEntry[]): StorageTreeEntry[] {
    return entries.sort((a, b) => (b.kind - a.kind) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

/// The Origin Private File System as a storage tree root
export function opfsTreeRoot(getRoot: () => Promise<FileSystemDirectoryHandle> = getOPFSRoot): StorageTreeRoot {
    const directory = async (path: readonly string[]): Promise<FileSystemDirectoryHandle> => {
        let dir = await getRoot();
        for (const name of path) {
            dir = await dir.getDirectoryHandle(name, { create: false });
        }
        return dir;
    };
    return {
        key: OPFS_TREE_ROOT_KEY,
        label: 'Origin Private File System',
        displayPath: 'opfs://',
        async list(path) {
            const dir = await directory(path);
            const entries: StorageTreeEntry[] = [];
            for await (const [name, handle] of dir.entries()) {
                entries.push({ name, kind: handle.kind === 'directory' ? StorageTreeEntryKind.Directory : StorageTreeEntryKind.File });
            }
            return sortStorageTreeEntries(entries);
        },
        async stat(path) {
            const dir = await directory(path.slice(0, -1));
            const handle = await dir.getFileHandle(path[path.length - 1], { create: false });
            try {
                const file = await handle.getFile();
                return { sizeBytes: file.size, modifiedMs: file.lastModified, note: null };
            } catch (error) {
                // Files with an open sync access handle, e.g. the databases of a live HyperDB instance,
                // may refuse to be read.
                const name = (error as Error)?.name;
                const inUse = name === 'NoModificationAllowedError' || name === 'InvalidStateError';
                return { sizeBytes: null, modifiedMs: null, note: inUse ? 'in use' : 'unavailable' };
            }
        },
    };
}

/// A native folder as a storage tree root. Symlinks are listed as files and never followed.
export function nativeTreeRoot(dir: string, label: string, shownPath: string): StorageTreeRoot {
    return {
        key: `native:${dir}`,
        label,
        displayPath: shownPath,
        async list(path) {
            const entries = await NATIVE_FILE_SYSTEM.readDir(joinPath(dir, ...path));
            return sortStorageTreeEntries(entries.map(entry => ({
                name: entry.name,
                kind: entry.isDirectory && !entry.isSymlink ? StorageTreeEntryKind.Directory : StorageTreeEntryKind.File,
            })));
        },
        async stat(path) {
            const value = await NATIVE_FILE_SYSTEM.stat(joinPath(dir, ...path));
            return { sizeBytes: value.size, modifiedMs: value.mtime == null ? null : Date.parse(value.mtime), note: null };
        },
    };
}

/// The workbook routing the storage browser reads its native roots from
export interface StorageTreeWorkbooks {
    /// The user-facing workbook order, as workbook UUIDs
    getWorkbookOrder(): string[];
    /// The physical location of a workbook's files
    getWorkbookLocation(workbookId: string): WorkbookLocation;
}

/// The roots of the storage browser: the OPFS root, followed by the native workbook folders on desktop
export function listStorageTreeRoots(workbooks: StorageTreeWorkbooks, desktop: boolean = isDesktopHost()): StorageTreeRoot[] {
    const roots = [opfsTreeRoot()];
    if (!desktop) {
        return roots;
    }
    const seen = new Set<string>();
    for (const workbookId of workbooks.getWorkbookOrder()) {
        const location = workbooks.getWorkbookLocation(workbookId);
        if (location.type !== StorageBackendType.Native || !location.nativePath || seen.has(location.nativePath)) {
            continue;
        }
        seen.add(location.nativePath);
        roots.push(nativeTreeRoot(location.nativePath, workbookId, displayPath(workbookId, location)));
    }
    return roots;
}
