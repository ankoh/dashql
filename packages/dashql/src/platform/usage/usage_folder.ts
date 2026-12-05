// The usage folder of the origin private file system: the client id and a file of usage events per instance, see
// docs/wip/usage_tracking.md
import type * as core from '../../core/index.js';
import { getOPFSRoot } from '../opfs_root.js';

/// The folder of the usage events below the OPFS root
export const USAGE_FOLDER = 'usage';
/// The file that keeps the id of the client
export const USAGE_CLIENT_FILE = 'client.json';
/// The extension of the files of the instances, Arrow IPC streams
export const USAGE_FILE_EXTENSION = '.arrows';
/// How long the files of the instances stay
export const USAGE_RETENTION_DAYS = 90;

const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/// A UUIDv7 (RFC 9562): the milliseconds since the epoch in the first 48 bits, then the version, 74 random bits and the
/// variant. The ids of the instances of a client sort by the time they started.
export function uuidv7(now: number = Date.now()): string {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    let ms = Math.max(0, Math.floor(now));
    for (let i = 5; i >= 0; --i) {
        bytes[i] = ms % 256;
        ms = Math.floor(ms / 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/// The milliseconds since the epoch of a UUIDv7, null for another id
export function uuidv7Time(id: string): number | null {
    if (!UUID.test(id) || id[14] !== '7') return null;
    return parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

/// The usage folder
export async function usageFolder(): Promise<FileSystemDirectoryHandle> {
    return (await getOPFSRoot()).getDirectoryHandle(USAGE_FOLDER, { create: true });
}

/// The id of the client, created with the first instance and kept in the usage folder
export async function readUsageClientId(folder: FileSystemDirectoryHandle): Promise<string> {
    try {
        const file = await (await folder.getFileHandle(USAGE_CLIENT_FILE)).getFile();
        const clientId: unknown = (JSON.parse(await file.text()) as { clientId?: unknown }).clientId;
        if (typeof clientId === 'string' && UUID.test(clientId)) return clientId;
    } catch {
        // No client yet, or a file that doesn't read: a new client
    }
    const clientId = crypto.randomUUID();
    const handle = await folder.getFileHandle(USAGE_CLIENT_FILE, { create: true });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify({ clientId }));
    await writable.close();
    return clientId;
}

/// The name of the file of an instance
export function usageFileName(instanceId: string): string {
    return `${instanceId}${USAGE_FILE_EXTENSION}`;
}

/// Append bytes to the end of a file, creating it
async function appendBytes(folder: FileSystemDirectoryHandle, name: string, bytes: Uint8Array): Promise<void> {
    const handle = await folder.getFileHandle(name, { create: true });
    const size = (await handle.getFile()).size;
    const writable = await handle.createWritable({ keepExistingData: true });
    try {
        const buffer = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(buffer).set(bytes);
        await writable.write({ type: 'write', position: size, data: buffer });
        await writable.close();
    } catch (e) {
        await writable.abort().catch(() => undefined);
        throw e;
    }
}

/// What the runtime records the usage events of an instance with, `usage` of `RuntimeOptions`
export interface RuntimeUsageOptions {
    folder: FileSystemDirectoryHandle;
    clientId: string;
    instanceId: string;
    appVersion: string;
    buildMode: string;
    platform: string;
}

/// The usage of a runtime: the ids and the context of the instance, and the appends to its file in the order of the
/// calls
export function createRuntimeUsage(options: RuntimeUsageOptions): core.RuntimeUsage {
    const name = usageFileName(options.instanceId);
    let appended: Promise<void> = Promise.resolve();
    return {
        clientId: options.clientId,
        instanceId: options.instanceId,
        appVersion: options.appVersion,
        buildMode: options.buildMode,
        platform: options.platform,
        append: (bytes: Uint8Array) => {
            const append = appended.then(() => appendBytes(options.folder, name, bytes));
            appended = append.catch(() => undefined);
            return append;
        },
    };
}

/// A file of the usage folder
export interface UsageFileEntry {
    /// The instance of the file
    instanceId: string;
    name: string;
    /// The size in bytes
    size: number;
    /// When the instance started, from its UUIDv7, null for an id of another kind
    startedAt: number | null;
    /// When the file was last written
    lastModified: number;
}

/// The files of the instances in the usage folder, the latest instance first
export async function listUsageFiles(folder: FileSystemDirectoryHandle): Promise<UsageFileEntry[]> {
    const entries: UsageFileEntry[] = [];
    for await (const [name, handle] of folder.entries()) {
        if (handle.kind !== 'file' || !name.endsWith(USAGE_FILE_EXTENSION)) continue;
        const instanceId = name.slice(0, -USAGE_FILE_EXTENSION.length);
        if (!UUID.test(instanceId)) continue;
        const file = await (handle as FileSystemFileHandle).getFile();
        entries.push({ instanceId, name, size: file.size, startedAt: uuidv7Time(instanceId), lastModified: file.lastModified });
    }
    return entries.sort((a, b) => (a.instanceId < b.instanceId ? 1 : a.instanceId > b.instanceId ? -1 : 0));
}

/// The bytes of the file of an instance
export async function readUsageFile(folder: FileSystemDirectoryHandle, instanceId: string): Promise<Uint8Array> {
    const file = await (await folder.getFileHandle(usageFileName(instanceId))).getFile();
    return new Uint8Array(await file.arrayBuffer());
}

/// Remove the files of the instances that started longer ago than the retention, never the one of a running instance.
/// Resolves with the instances whose files were removed.
export async function removeExpiredUsageFiles(
    folder: FileSystemDirectoryHandle,
    running: string,
    now: number = Date.now(),
    retentionDays: number = USAGE_RETENTION_DAYS,
): Promise<string[]> {
    const removed: string[] = [];
    for (const entry of await listUsageFiles(folder)) {
        const started = entry.startedAt ?? entry.lastModified;
        if (entry.instanceId === running || now - started <= retentionDays * DAY_MS) continue;
        await folder.removeEntry(entry.name);
        removed.push(entry.instanceId);
    }
    return removed;
}
