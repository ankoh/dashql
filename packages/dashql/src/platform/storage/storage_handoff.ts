import type * as core from '../../core/index.js';
import { isNotFound } from './directory_files.js';
import { STORAGE_MANIFEST_FILE } from './storage_backend.js';
import { withManifestLock } from './storage_migration.js';

// The handoff of the storage root from the Electron app to the Tauri app (docs/wip/tauri_migration.md, phase 3).
// Electron keeps the root in the origin private file system of Chromium, which WebKit can't read: the Electron app copies
// its files into the handoff folder of its host before it installs the Tauri app, the first start of the Tauri app copies
// them into its own root. The core decides which files go, writes the marker and decides whether to import
// (`workbook_format::handoff`); this module walks the root and moves the bytes.

/// The bytes of a file that one call moves: a root holds databases and results of gigabytes, the host and the page hold
/// a chunk at a time
export const HANDOFF_CHUNK_BYTES = 16 << 20;

/// The handoff folder of the Electron host, `<appData>/DashQL/handoff/`
export interface HandoffWriter {
    /// Empty the folder, its marker first
    begin(): Promise<void>;
    /// Write the bytes of a file of the root at an offset, by its path below the root. Offset 0 starts the file.
    writeFile(path: string, offset: number, data: Uint8Array): Promise<void>;
    /// Write the marker `complete.json` after every file
    complete(marker: string): Promise<void>;
}

/// The handoff folder as the Tauri host reads it
export interface HandoffReader {
    /// The text of `complete.json`, null without a complete handoff
    readMarker(): Promise<string | null>;
    /// Bytes of a file of the handoff by its path below the root, `length` from `offset`
    readFile(path: string, offset: number, length: number): Promise<Uint8Array>;
    /// Keep the folder as imported, the next start doesn't import it again
    finish(): Promise<void>;
}

/// The bytes copied so far of all bytes
export type HandoffProgress = (copiedBytes: number, totalBytes: number) => void;

/// How a handoff moves its bytes
export interface HandoffOptions {
    onProgress?: HandoffProgress;
    /// The bytes of a call, HANDOFF_CHUNK_BYTES
    chunkBytes?: number;
}

/// The names of a path, `/` separated
function names(path: string): string[] {
    return path.split('/').filter(name => name.length > 0);
}

/// The directory of the file of a path, created if `create`
async function parentOf(root: FileSystemDirectoryHandle, path: string, create: boolean): Promise<[FileSystemDirectoryHandle, string]> {
    const parts = names(path);
    const name = parts.pop() ?? '';
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
    return [dir, name];
}

/// The files below a directory with their sizes
async function listFiles(dir: FileSystemDirectoryHandle, prefix: string, files: core.HandoffFile[]): Promise<core.HandoffFile[]> {
    for await (const [name, handle] of dir.entries()) {
        const path = prefix + name;
        if (handle.kind === 'directory') {
            await listFiles(handle as FileSystemDirectoryHandle, `${path}/`, files);
        } else {
            files.push({ path, size: (await (handle as FileSystemFileHandle).getFile()).size });
        }
    }
    return files;
}

/// The text of the manifest of a root, null without one
async function readManifest(root: FileSystemDirectoryHandle): Promise<string | null> {
    try {
        return await (await (await root.getFileHandle(STORAGE_MANIFEST_FILE, { create: false })).getFile()).text();
    } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
    }
}

/// The chunks of a file: offset and length, one of length 0 for an empty file
function chunksOf(size: number, chunkBytes: number): [number, number][] {
    const chunks: [number, number][] = [];
    let offset = 0;
    do {
        const length = Math.min(chunkBytes, size - offset);
        chunks.push([offset, length]);
        offset += length;
    } while (offset < size);
    return chunks;
}

/// Copy the files of a storage root into the handoff folder of the Electron host, the marker last. The writers of the
/// root are stopped: the files are the ones the Tauri app starts with. Returns the number of files.
export async function exportStorageHandoff(
    dashql: core.DashQL,
    root: FileSystemDirectoryHandle,
    writer: HandoffWriter,
    appVersion: string,
    { onProgress = () => {}, chunkBytes = HANDOFF_CHUNK_BYTES }: HandoffOptions = {},
): Promise<number> {
    const plan = dashql.planHandoffExport(await listFiles(root, '', []), await readManifest(root), appVersion);
    const total = plan.files.reduce((sum, file) => sum + file.size, 0);
    let copied = 0;
    onProgress(copied, total);
    await writer.begin();
    for (const file of plan.files) {
        const [dir, name] = await parentOf(root, file.path, false);
        const blob = await (await dir.getFileHandle(name, { create: false })).getFile();
        if (blob.size !== file.size) throw new Error(`The file ${file.path} changed during the handoff`);
        for (const [offset, length] of chunksOf(file.size, chunkBytes)) {
            await writer.writeFile(file.path, offset, new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()));
            copied += length;
            onProgress(copied, total);
        }
    }
    await writer.complete(plan.marker);
    return plan.files.length;
}

/// Copy the handoff of the Electron app into the storage root of the Tauri app, if it has none yet: the manifest last,
/// an interrupted import repeats at the next start. Runs before the migration of the storage, which brings the files of
/// the handoff to the current version, and holds the lock of the manifest. Returns the plan of the import, null if there
/// was nothing to import.
export async function importStorageHandoff(
    dashql: core.DashQL,
    root: FileSystemDirectoryHandle,
    reader: HandoffReader,
    options: HandoffOptions = {},
): Promise<core.HandoffImportPlan | null> {
    return await withManifestLock(() => importLocked(dashql, root, reader, options));
}

async function importLocked(
    dashql: core.DashQL,
    root: FileSystemDirectoryHandle,
    reader: HandoffReader,
    { onProgress = () => {}, chunkBytes = HANDOFF_CHUNK_BYTES }: HandoffOptions,
): Promise<core.HandoffImportPlan | null> {
    const marker = await reader.readMarker();
    if (marker === null) return null;
    const plan = dashql.planHandoffImport(marker, (await readManifest(root)) !== null);
    if (plan === null) return null;
    const total = plan.files.reduce((sum, file) => sum + file.size, 0);
    let copied = 0;
    onProgress(copied, total);
    for (const file of plan.files) {
        const [dir, name] = await parentOf(root, file.path, true);
        const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
        try {
            for (const [offset, length] of chunksOf(file.size, chunkBytes)) {
                const bytes = await reader.readFile(file.path, offset, length);
                if (bytes.byteLength !== length) throw new Error(`The handoff has ${file.path} of another size`);
                // WebKit writes the whole buffer of a view, the bytes of the Tauri host are a view into the frame of
                // the answer: a copy holds only the bytes of the chunk
                await writable.write(bytes.slice() as Uint8Array<ArrayBuffer>);
                copied += length;
                onProgress(copied, total);
            }
            await writable.close();
        } catch (error) {
            await writable.abort().catch(() => {});
            throw error;
        }
    }
    await reader.finish();
    return plan;
}
