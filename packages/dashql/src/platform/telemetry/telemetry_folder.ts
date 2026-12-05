// The telemetry folder of the origin private file system: the client id and the segments of the telemetry events of the
// instances, see docs/wip/telemetry.md
import type * as core from '../../core/index.js';
import { getOPFSRoot } from '../opfs_root.js';

/// The folder of the telemetry events below the OPFS root
export const TELEMETRY_FOLDER = 'telemetry';
/// The file that keeps the id of the client
export const TELEMETRY_CLIENT_FILE = 'client.json';
/// The extension of the segments of the instances, Arrow IPC streams
export const TELEMETRY_FILE_EXTENSION = '.arrows';
/// How long the segments of the instances stay
export const TELEMETRY_RETENTION_DAYS = 90;
/// The size that the segments of the folder keep below, the oldest go first
export const TELEMETRY_BUDGET_BYTES = 16 * 1024 * 1024;
/// The prefix of the Web Lock that an instance holds while it runs
export const TELEMETRY_LOCK_PREFIX = 'dashql-telemetry-';

const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/// A segment `<instance>.<segment>.arrows`; a file without a segment is segment 0, the name of the first version
const SEGMENT_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.(0|[1-9][0-9]*))?\.arrows$/;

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

/// The telemetry folder
export async function telemetryFolder(): Promise<FileSystemDirectoryHandle> {
    return (await getOPFSRoot()).getDirectoryHandle(TELEMETRY_FOLDER, { create: true });
}

/// The id of the client, created with the first instance and kept in the telemetry folder
export async function readTelemetryClientId(folder: FileSystemDirectoryHandle): Promise<string> {
    try {
        const file = await (await folder.getFileHandle(TELEMETRY_CLIENT_FILE)).getFile();
        const clientId: unknown = (JSON.parse(await file.text()) as { clientId?: unknown }).clientId;
        if (typeof clientId === 'string' && UUID.test(clientId)) return clientId;
    } catch {
        // No client yet, or a file that doesn't read: a new client
    }
    const clientId = crypto.randomUUID();
    const handle = await folder.getFileHandle(TELEMETRY_CLIENT_FILE, { create: true });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify({ clientId }));
    await writable.close();
    return clientId;
}

/// The name of a segment of an instance
export function telemetryFileName(instanceId: string, segment: number): string {
    return `${instanceId}.${segment}${TELEMETRY_FILE_EXTENSION}`;
}

/// Hold the Web Lock of an instance for as long as the page lives: the cleanup keeps the segment that it writes
export function holdTelemetryLock(instanceId: string): void {
    void navigator.locks?.request(`${TELEMETRY_LOCK_PREFIX}${instanceId}`, () => new Promise<void>(() => undefined));
}

/// The instances whose Web Lock is held
async function runningTelemetryInstances(): Promise<Set<string>> {
    const state = await navigator.locks?.query();
    const names = [...(state?.held ?? []), ...(state?.pending ?? [])].map(lock => lock.name ?? '');
    return new Set(names.filter(name => name.startsWith(TELEMETRY_LOCK_PREFIX)).map(name => name.slice(TELEMETRY_LOCK_PREFIX.length)));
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

/// What the runtime records the telemetry events of an instance with, `telemetry` of `RuntimeOptions`
export interface RuntimeTelemetryOptions {
    folder: FileSystemDirectoryHandle;
    clientId: string;
    instanceId: string;
    appVersion: string;
    buildMode: string;
    platform: string;
}

/// The telemetry of a runtime: the ids and the context of the instance, and the appends to its segments in the order of
/// the calls. Once a segment is done, the folder is cleaned up.
export function createRuntimeTelemetry(options: RuntimeTelemetryOptions): core.RuntimeTelemetry {
    let appended: Promise<void> = Promise.resolve();
    let current = 0;
    return {
        clientId: options.clientId,
        instanceId: options.instanceId,
        appVersion: options.appVersion,
        buildMode: options.buildMode,
        platform: options.platform,
        append: (segment: number, bytes: Uint8Array) => {
            const started = segment > current;
            current = Math.max(current, segment);
            const append = appended.then(async () => {
                await appendBytes(options.folder, telemetryFileName(options.instanceId, segment), bytes);
                if (started) await cleanUpTelemetryFolder(options.folder, { running: [options.instanceId] }).catch(() => undefined);
            });
            appended = append.catch(() => undefined);
            return append;
        },
    };
}

/// A segment of the telemetry folder
export interface TelemetryFileEntry {
    /// The instance of the segment
    instanceId: string;
    segment: number;
    name: string;
    /// The size in bytes
    size: number;
    /// When the instance started, from its UUIDv7, null for an id of another kind
    startedAt: number | null;
    /// When the file was last written
    lastModified: number;
}

/// The segments of the instances in the telemetry folder, the latest instance first, its latest segment first
export async function listTelemetryFiles(folder: FileSystemDirectoryHandle): Promise<TelemetryFileEntry[]> {
    const entries: TelemetryFileEntry[] = [];
    for await (const [name, handle] of folder.entries()) {
        const match = handle.kind === 'file' ? SEGMENT_FILE.exec(name) : null;
        if (match == null) continue;
        const instanceId = match[1];
        const file = await (handle as FileSystemFileHandle).getFile();
        entries.push({
            instanceId,
            segment: Number(match[2] ?? 0),
            name,
            size: file.size,
            startedAt: uuidv7Time(instanceId),
            lastModified: file.lastModified,
        });
    }
    return entries.sort((a, b) => (a.instanceId !== b.instanceId ? (a.instanceId < b.instanceId ? 1 : -1) : b.segment - a.segment));
}

/// The bytes of a segment
export async function readTelemetryFile(folder: FileSystemDirectoryHandle, name: string): Promise<Uint8Array> {
    const file = await (await folder.getFileHandle(name)).getFile();
    return new Uint8Array(await file.arrayBuffer());
}

/// The limits of the telemetry folder
export interface TelemetryCleanupOptions {
    /// The instances that run besides those whose Web Lock is held, e.g. the own one
    running?: string[];
    now?: number;
    retentionDays?: number;
    budgetBytes?: number;
}

/// The segments to remove: those of instances that started longer ago than the retention, then the oldest ones until
/// the others fit into the budget. The latest segment of a running instance stays, the instance appends to it.
export function telemetryFilesToRemove(
    files: readonly TelemetryFileEntry[],
    running: ReadonlySet<string>,
    options: { now: number; retentionDays: number; budgetBytes: number },
): TelemetryFileEntry[] {
    const latest = new Map<string, number>();
    for (const file of files) latest.set(file.instanceId, Math.max(latest.get(file.instanceId) ?? 0, file.segment));
    const kept = (file: TelemetryFileEntry) => running.has(file.instanceId) && latest.get(file.instanceId) === file.segment;
    // The oldest instance first, its first segment first
    const oldestFirst = [...files].sort((a, b) => (a.instanceId !== b.instanceId ? (a.instanceId < b.instanceId ? -1 : 1) : a.segment - b.segment));
    const removed: TelemetryFileEntry[] = [];
    let size = files.reduce((sum, file) => sum + file.size, 0);
    for (const file of oldestFirst) {
        if (kept(file)) continue;
        const started = file.startedAt ?? file.lastModified;
        if (options.now - started > options.retentionDays * DAY_MS || size > options.budgetBytes) {
            removed.push(file);
            size -= file.size;
        }
    }
    return removed;
}

/// Remove the segments of the instances that started longer ago than the retention, and the oldest ones while the
/// folder is larger than its budget. Resolves with the removed segments.
export async function cleanUpTelemetryFolder(folder: FileSystemDirectoryHandle, options: TelemetryCleanupOptions = {}): Promise<TelemetryFileEntry[]> {
    const running = await runningTelemetryInstances();
    for (const instanceId of options.running ?? []) running.add(instanceId);
    const remove = telemetryFilesToRemove(await listTelemetryFiles(folder), running, {
        now: options.now ?? Date.now(),
        retentionDays: options.retentionDays ?? TELEMETRY_RETENTION_DAYS,
        budgetBytes: options.budgetBytes ?? TELEMETRY_BUDGET_BYTES,
    });
    for (const file of remove) await folder.removeEntry(file.name);
    return remove;
}
