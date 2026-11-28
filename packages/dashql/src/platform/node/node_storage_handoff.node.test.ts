import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import * as core from '../../core/index.js';
import { exportStorageHandoff, HandoffReader, HandoffWriter, importStorageHandoff } from '../storage/storage_handoff.js';
import { openNodeRoot } from './node_directory_handle.js';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;

/// A folder of the host with files, by their paths below it
function folder(files: Record<string, string>): string {
    const dir = mkdtempSync(path.join(process.env.TEST_TMPDIR ?? tmpdir(), 'dashql-handoff-'));
    for (const [file, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        writeFileSync(path.join(dir, file), text);
    }
    return dir;
}

/// The files below a folder of the host with their texts
function contents(dir: string): Record<string, string> {
    const files: Record<string, string> = {};
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        files[path.relative(dir, file).split(path.sep).join('/')] = readFileSync(file, 'utf8');
    }
    return files;
}

/// The calls of a file in chunks of 4 bytes
function chunks(call: string, size: number): string[] {
    return Array.from({ length: Math.ceil(size / 4) }, (_, index) => `${call} ${index * 4}`);
}

/// The handoff folder of a host in memory, with the order of the calls
class MemoryHandoff implements HandoffWriter, HandoffReader {
    readonly files = new Map<string, Uint8Array>();
    readonly calls: string[] = [];
    marker: string | null = null;
    async begin() {
        this.calls.push('begin');
        this.files.clear();
        this.marker = null;
    }
    async writeFile(file: string, offset: number, data: Uint8Array) {
        this.calls.push(`write ${file} ${offset}`);
        const head = offset === 0 ? new Uint8Array() : this.files.get(file)!;
        expect(head.byteLength).toBe(offset);
        const next = new Uint8Array(offset + data.byteLength);
        next.set(head);
        next.set(data, offset);
        this.files.set(file, next);
    }
    async complete(marker: string) {
        this.calls.push('complete');
        this.marker = marker;
    }
    async readMarker() {
        return this.marker;
    }
    async readFile(file: string, offset: number, length: number) {
        this.calls.push(`read ${file} ${offset}`);
        const data = this.files.get(file);
        if (data === undefined) throw new Error(`no file ${file}`);
        return data.slice(offset, offset + length);
    }
    async finish() {
        this.calls.push('finish');
    }
}

// The rules of the handoff are tested in the core (`workbook_format::handoff`), these tests move the files of a root
describe('storage handoff', () => {
    let dql: core.DashQL;
    let STORAGE_VERSION = 0;
    beforeAll(async () => {
        dql = await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED });
        ({ storageVersion: STORAGE_VERSION } = dql.storageVersions());
    });

    it('copies the stored files of a root into an empty root, the manifest last', async () => {
        const manifest = JSON.stringify({ storageVersion: STORAGE_VERSION });
        const source = folder({
            'dashql-manifest.json': manifest,
            'workbooktree/dashql-folder.json': '{}',
            'workbooks/a/scripts/q.sql': 'select 1',
            'workbooks/a/scripts/q.sql.crswap': 'partial',
            'clouds/local.hyper': 'database',
            'clouds/empty': '',
            'instances/i/compute.hyper': 'window',
            'exports/e/t.parquet': 'export',
        });
        const handoff = new MemoryHandoff();
        const progress: [number, number][] = [];
        const onProgress = (copied: number, total: number) => progress.push([copied, total]);
        const count = await exportStorageHandoff(dql, await openNodeRoot(source), handoff, '1.2.3', { onProgress, chunkBytes: 4 });
        expect(count).toBe(5);
        expect(handoff.calls).toEqual([
            'begin',
            'write clouds/empty 0',
            'write clouds/local.hyper 0',
            'write clouds/local.hyper 4',
            ...chunks('write dashql-manifest.json', manifest.length),
            'write workbooks/a/scripts/q.sql 0',
            'write workbooks/a/scripts/q.sql 4',
            'write workbooktree/dashql-folder.json 0',
            'complete',
        ]);
        const total = 'database'.length + manifest.length + 'select 1'.length + '{}'.length;
        expect(progress[0]).toEqual([0, total]);
        expect(progress.at(-1)).toEqual([total, total]);
        expect(JSON.parse(handoff.marker!)).toMatchObject({ format: 1, appVersion: '1.2.3', storageVersion: STORAGE_VERSION });

        handoff.calls.length = 0;
        const target = folder({});
        const plan = await importStorageHandoff(dql, await openNodeRoot(target), handoff, { chunkBytes: 4 });
        expect(plan?.appVersion).toBe('1.2.3');
        expect(handoff.calls).toEqual([
            'read clouds/empty 0',
            'read clouds/local.hyper 0',
            'read clouds/local.hyper 4',
            'read workbooks/a/scripts/q.sql 0',
            'read workbooks/a/scripts/q.sql 4',
            'read workbooktree/dashql-folder.json 0',
            ...chunks('read dashql-manifest.json', manifest.length),
            'finish',
        ]);
        expect(contents(target)).toEqual({
            'clouds/empty': '',
            'clouds/local.hyper': 'database',
            'dashql-manifest.json': manifest,
            'workbooks/a/scripts/q.sql': 'select 1',
            'workbooktree/dashql-folder.json': '{}',
        });
    });

    it('imports nothing without a marker or into a root with a manifest', async () => {
        const handoff = new MemoryHandoff();
        expect(await importStorageHandoff(dql, await openNodeRoot(folder({})), handoff)).toBeNull();
        await exportStorageHandoff(dql, await openNodeRoot(folder({ 'workbooks/a/x': 'x' })), handoff, '1.2.3');
        handoff.calls.length = 0;
        const own = folder({ 'dashql-manifest.json': '{"storageVersion": 1}', 'workbooks/b/y': 'y' });
        expect(await importStorageHandoff(dql, await openNodeRoot(own), handoff)).toBeNull();
        expect(handoff.calls).toEqual([]);
        expect(contents(own)).toEqual({ 'dashql-manifest.json': '{"storageVersion": 1}', 'workbooks/b/y': 'y' });
    });

    it('refuses the handoff of a newer storage', async () => {
        const handoff = new MemoryHandoff();
        handoff.marker = JSON.stringify({ format: 1, appVersion: '9.0.0', storageVersion: STORAGE_VERSION + 1, files: [] });
        await expect(importStorageHandoff(dql, await openNodeRoot(folder({})), handoff)).rejects.toThrow(/storage version/);
        expect(handoff.calls).toEqual([]);
    });
});
