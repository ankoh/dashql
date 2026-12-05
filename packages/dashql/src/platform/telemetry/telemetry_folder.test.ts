// The telemetry folder in a folder of the test root: the ids of the instances, the appends to their segments, the listing
// and the cleanup by age and by budget
import { afterEach, describe, expect, it } from 'vitest';

import { getOPFSRoot } from '../opfs_root.js';
import {
    cleanUpTelemetryFolder,
    createRuntimeTelemetry,
    listTelemetryFiles,
    readTelemetryFile,
    TELEMETRY_CLIENT_FILE,
    telemetryFileName,
    telemetryFilesToRemove,
    uuidv7,
    uuidv7Time,
    type TelemetryFileEntry,
} from './telemetry_folder.js';

const DAY_MS = 86_400_000;
const NOW = 1_733_400_000_000;

/// A segment of the listing
function entry(instanceId: string, segment: number, size: number): TelemetryFileEntry {
    return { instanceId, segment, name: telemetryFileName(instanceId, segment), size, startedAt: uuidv7Time(instanceId), lastModified: NOW };
}

describe('the telemetry folder', () => {
    let dir: string | null = null;

    afterEach(async () => {
        if (dir != null) await (await getOPFSRoot()).removeEntry(dir, { recursive: true });
        dir = null;
    });

    async function folder(): Promise<FileSystemDirectoryHandle> {
        dir = `telemetry-test-${crypto.randomUUID()}`;
        return (await getOPFSRoot()).getDirectoryHandle(dir, { create: true });
    }

    function telemetry(telemetryFolder: FileSystemDirectoryHandle, instanceId: string) {
        return createRuntimeTelemetry({ folder: telemetryFolder, clientId: crypto.randomUUID(), instanceId, appVersion: '1', buildMode: 'production', platform: 'web' });
    }

    it('makes UUIDv7 ids that sort by their time', () => {
        const id = uuidv7(1_733_400_000_123);
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(uuidv7Time(id)).toBe(1_733_400_000_123);
        expect(uuidv7(1_733_400_000_124) > id).toBe(true);
        expect(uuidv7Time(crypto.randomUUID())).toBeNull();
    });

    it('appends to the segments in the order of the calls', async () => {
        const telemetryFolder = await folder();
        const instance = telemetry(telemetryFolder, uuidv7());
        await Promise.all([instance.append(0, Uint8Array.of(1, 2)), instance.append(0, Uint8Array.of(3)), instance.append(1, Uint8Array.of(4, 5))]);
        expect([...await readTelemetryFile(telemetryFolder, telemetryFileName(instance.instanceId, 0))]).toEqual([1, 2, 3]);
        expect([...await readTelemetryFile(telemetryFolder, telemetryFileName(instance.instanceId, 1))]).toEqual([4, 5]);
    });

    it('lists the segments, the latest instance and segment first', async () => {
        const telemetryFolder = await folder();
        // Ids of now: the start of segment 1 cleans up and would remove instances past the retention
        const now = Date.now();
        const older = uuidv7(now - 2 * DAY_MS);
        const newer = uuidv7(now - DAY_MS);
        await telemetry(telemetryFolder, older).append(0, Uint8Array.of(1));
        const instance = telemetry(telemetryFolder, newer);
        await instance.append(0, Uint8Array.of(1));
        await instance.append(1, Uint8Array.of(1, 2));
        // The name of the first version is segment 0, other files of the folder are no segments
        await (await telemetryFolder.getFileHandle(`${older.slice(0, -1)}0.arrows`, { create: true })).createWritable().then(w => w.close());
        await (await telemetryFolder.getFileHandle(TELEMETRY_CLIENT_FILE, { create: true })).createWritable().then(w => w.close());

        const files = await listTelemetryFiles(telemetryFolder);
        expect(files.map(file => [file.instanceId, file.segment])).toEqual([
            [newer, 1], [newer, 0], [older, 0], [`${older.slice(0, -1)}0`, 0],
        ].sort((a, b) => (a[0] === b[0] ? 0 : a[0] < b[0] ? 1 : -1)));
        expect(files[0].size).toBe(2);
        expect(files[0].startedAt).toBe(now - DAY_MS);
    });

    it('removes the segments past the retention, then the oldest ones over the budget', () => {
        const old = uuidv7(NOW - 100 * DAY_MS);
        const a = uuidv7(NOW - 30 * DAY_MS);
        const b = uuidv7(NOW - 20 * DAY_MS);
        const running = uuidv7(NOW - 200 * DAY_MS);
        const files = [entry(old, 0, 10), entry(a, 0, 40), entry(a, 1, 40), entry(b, 0, 40), entry(running, 0, 40), entry(running, 1, 40)];
        const removed = (budgetBytes: number) =>
            telemetryFilesToRemove(files, new Set([running]), { now: NOW, retentionDays: 90, budgetBytes }).map(file => file.name);

        // Within the budget only the expired segments go, the done segment of a running instance too
        expect(removed(1000)).toEqual([telemetryFileName(running, 0), telemetryFileName(old, 0)]);
        // Over the budget the oldest go until the rest fits, never the segment that a running instance writes
        expect(removed(90)).toEqual([telemetryFileName(running, 0), telemetryFileName(old, 0), telemetryFileName(a, 0), telemetryFileName(a, 1)]);
        expect(removed(0)).toEqual([telemetryFileName(running, 0), telemetryFileName(old, 0), telemetryFileName(a, 0), telemetryFileName(a, 1), telemetryFileName(b, 0)]);
    });

    it('cleans up the folder, and when an instance starts its next segment', async () => {
        const telemetryFolder = await folder();
        const old = uuidv7(Date.now() - 100 * DAY_MS);
        await telemetry(telemetryFolder, old).append(0, Uint8Array.of(1));
        const instance = telemetry(telemetryFolder, uuidv7());
        await instance.append(0, new Uint8Array(10));
        expect((await cleanUpTelemetryFolder(telemetryFolder, { running: [instance.instanceId] })).map(file => file.instanceId)).toEqual([old]);

        // The cleanup also runs when an instance starts its next segment, not when it appends to its current one
        const expired = uuidv7(Date.now() - 100 * DAY_MS);
        await telemetry(telemetryFolder, expired).append(0, Uint8Array.of(1));
        await instance.append(0, new Uint8Array(10));
        expect((await listTelemetryFiles(telemetryFolder)).map(file => file.instanceId)).toContain(expired);
        await instance.append(1, new Uint8Array(10));
        expect((await listTelemetryFiles(telemetryFolder)).map(file => file.name)).toEqual([telemetryFileName(instance.instanceId, 1), telemetryFileName(instance.instanceId, 0)]);
    });
});
