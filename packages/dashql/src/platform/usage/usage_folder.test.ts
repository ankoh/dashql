// The usage folder in a folder of the test root: the ids of the instances, the appends, the listing and the retention
import { afterEach, describe, expect, it } from 'vitest';

import { getOPFSRoot } from '../opfs_root.js';
import {
    createRuntimeUsage,
    listUsageFiles,
    readUsageFile,
    removeExpiredUsageFiles,
    USAGE_CLIENT_FILE,
    uuidv7,
    uuidv7Time,
} from './usage_folder.js';

const DAY_MS = 86_400_000;

describe('the usage folder', () => {
    let dir: string | null = null;

    afterEach(async () => {
        if (dir != null) await (await getOPFSRoot()).removeEntry(dir, { recursive: true });
        dir = null;
    });

    async function folder(): Promise<FileSystemDirectoryHandle> {
        dir = `usage-test-${crypto.randomUUID()}`;
        return (await getOPFSRoot()).getDirectoryHandle(dir, { create: true });
    }

    it('makes UUIDv7 ids that sort by their time', () => {
        const id = uuidv7(1_733_400_000_123);
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(uuidv7Time(id)).toBe(1_733_400_000_123);
        expect(uuidv7(1_733_400_000_124) > id).toBe(true);
        expect(uuidv7Time(crypto.randomUUID())).toBeNull();
    });

    it('appends in the order of the calls', async () => {
        const usageFolder = await folder();
        const usage = createRuntimeUsage({ folder: usageFolder, clientId: crypto.randomUUID(), instanceId: uuidv7(), appVersion: '1', buildMode: 'production', platform: 'web' });
        await Promise.all([usage.append(Uint8Array.of(1, 2)), usage.append(Uint8Array.of(3)), usage.append(Uint8Array.of(4, 5))]);
        expect([...await readUsageFile(usageFolder, usage.instanceId)]).toEqual([1, 2, 3, 4, 5]);
    });

    it('lists the files of the instances, the latest first, and removes the expired ones', async () => {
        const usageFolder = await folder();
        const now = 1_733_400_000_000;
        const old = uuidv7(now - 100 * DAY_MS);
        const recent = uuidv7(now - 10 * DAY_MS);
        const running = uuidv7(now - 200 * DAY_MS);
        for (const id of [old, recent, running]) {
            const usage = createRuntimeUsage({ folder: usageFolder, clientId: crypto.randomUUID(), instanceId: id, appVersion: '1', buildMode: 'production', platform: 'web' });
            await usage.append(Uint8Array.of(1));
        }
        // Other files of the folder are no instances
        await (await usageFolder.getFileHandle(USAGE_CLIENT_FILE, { create: true })).createWritable().then(w => w.close());

        expect((await listUsageFiles(usageFolder)).map(file => file.instanceId)).toEqual([recent, old, running]);
        expect((await listUsageFiles(usageFolder))[0].startedAt).toBe(now - 10 * DAY_MS);

        expect(await removeExpiredUsageFiles(usageFolder, running, now)).toEqual([old]);
        expect((await listUsageFiles(usageFolder)).map(file => file.instanceId)).toEqual([recent, running]);
    });
});
