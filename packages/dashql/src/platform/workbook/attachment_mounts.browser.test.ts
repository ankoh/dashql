// The mounts of the attachments of a workbook folder in the embedded Hyper, on the engine of the browser tests of the
// app and the origin private file system of the browser
import type * as arrow from 'apache-arrow';
import { afterEach, describe, expect, it } from 'vitest';

import { AttachmentMounts } from './attachment_mounts.js';
import { exportArrowTableAsParquet } from '../hyperdb/hyperdb_parquet_export.js';
import type { HyperDB } from '../hyperdb/hyperdb_wasm.js';
import { getOPFSRoot } from '../opfs_root.js';
import { tableFromArrays } from '../testing/arrow_fixtures.js';
import { openTestHyperDB } from '../testing/test_hyperdb.js';

describe('AttachmentMounts', () => {
    let database: HyperDB | null = null;
    afterEach(async () => {
        await database?.terminate();
        database = null;
    });

    it('reads the columns of a workbook attachment through the mount of the workbook', async () => {
        database = await openTestHyperDB('attachment_mounts_test');
        const opfs = await getOPFSRoot();
        const name = `attachment-mounts-${crypto.randomUUID()}`;
        const root = await opfs.getDirectoryHandle(name, { create: true });
        const workbookId = crypto.randomUUID();
        const mounts = new AttachmentMounts(async () => root);
        const write = async (table: arrow.Table) => {
            const bytes = await exportArrowTableAsParquet(database!, table);
            const workbook = await (await root.getDirectoryHandle('workbooks', { create: true })).getDirectoryHandle(workbookId, { create: true });
            const folder = await workbook.getDirectoryHandle('attachments', { create: true });
            const writer = await (await folder.getFileHandle('sales.parquet', { create: true })).createWritable();
            await writer.write(bytes as BlobPart);
            await writer.close();
        };
        try {
            await write(tableFromArrays({ region: ['eu'], amount: Int32Array.from([1]) }));
            expect(await mounts.readColumns(database, workbookId, 'sales.parquet')).toEqual(['region', 'amount']);
            // A changed attachment is read again once the mount is marked stale
            await write(tableFromArrays({ id: Int32Array.from([1]) }));
            mounts.changed(workbookId);
            expect(await mounts.readColumns(database, workbookId, 'sales.parquet')).toEqual(['id']);
        } finally {
            await mounts.unmount(workbookId);
            await opfs.removeEntry(name, { recursive: true }).catch(() => {});
        }
    }, 60_000);
});
