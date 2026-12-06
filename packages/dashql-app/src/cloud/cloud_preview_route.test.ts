import * as core from '@akohn/dashql';
import { beforeAll, describe, expect, it } from 'vitest';

import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import type { WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { cloudOfLink } from '../app/loading/cloud_setup_gate.js';
import { cloudPreviewOfPath, isCloudPath } from './cloud_preview_route.js';
import { cloudPreviewPath } from './cloud_preview_path.js';
import type { CloudInstallation } from './cloud_store_schema.js';

// The path of a preview names the store, the published workbook and the version, a link finds its cloud by the store

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;
let dql: core.DashQL;
beforeAll(async () => {
    dql = await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED });
});

const STORE_ID = '0f0e0d0c-0b0a-4908-8706-050403020100';
const CLOUD_WORKBOOK = 'c0ffee00-0000-4000-8000-000000000001';
const VERSION = 'c0ffee00-0000-4000-8000-000000000011';
const PATH = `/clouds/${STORE_ID}/workbooks/${CLOUD_WORKBOOK}/versions/${VERSION}`;

/// A local workbook linked to the version, a preview or an imported one
function linked(workbookId: string, preview: boolean, storeId: string | null = STORE_ID): WorkbookScripts {
    const cloud = { workbookId: CLOUD_WORKBOOK, versionId: VERSION, connectionId: 'cloud', preview, ...(storeId == null ? {} : { storeId }) };
    return { workbookId, cloud: { preview }, workbookMetadata: { cloud } } as unknown as WorkbookScripts;
}

describe('the path of a preview', () => {
    it('names the store, the workbook and the version of a preview', () => {
        expect(cloudPreviewPath(dql, linked('p', true))).toBe(PATH);
        expect(isCloudPath(PATH)).toBe(true);
        // An imported version is a local workbook, a link without a store has no path
        expect(cloudPreviewPath(dql, linked('i', false))).toBeNull();
        expect(cloudPreviewPath(dql, linked('p', true, null))).toBeNull();
    });

    it('finds the preview of the path of a version', () => {
        const workbooks = [linked('imported', false), linked('preview', true)];
        expect(cloudPreviewOfPath(dql, PATH, workbooks)).toBe('preview');
        // The latest version is the cloud's to tell
        expect(cloudPreviewOfPath(dql, `/clouds/${STORE_ID}/workbooks/${CLOUD_WORKBOOK}`, workbooks)).toBeNull();
        expect(cloudPreviewOfPath(dql, '/workbooks/preview', workbooks)).toBeNull();
        expect(cloudPreviewOfPath(dql, '/clouds/broken', workbooks)).toBeNull();
    });
});

describe('cloudOfLink', () => {
    const server = { hyper: { protocol: 'V3_HTTP', endpoint: 'https://hyper.example.com' } };
    const cloud = (connectionId: string, params: object, storeId: string | null) => ({
        connectionId,
        connection: { params } as unknown as ConnectionState,
        installation: storeId == null ? null : { storeId } as CloudInstallation,
    });

    it('takes the cloud of the store, then the cloud with the params, then the single cloud', () => {
        const link = { storeId: STORE_ID, workbookId: CLOUD_WORKBOOK };
        const withParams = { ...link, connection: server };
        const other = { hyper: { protocol: 'V3_HTTP', endpoint: 'https://other.example.com' } };
        expect(cloudOfLink(dql, withParams, [cloud('a', other, null), cloud('b', other, STORE_ID)])).toBe('b');
        expect(cloudOfLink(dql, withParams, [cloud('a', other, null), cloud('b', server, null)])).toBe('b');
        expect(cloudOfLink(dql, withParams, [cloud('a', other, null)])).toBeNull();
        // A path in the app names no connection
        expect(cloudOfLink(dql, link, [cloud('a', other, null)])).toBe('a');
        expect(cloudOfLink(dql, link, [cloud('a', other, null), cloud('b', server, null)])).toBeNull();
    });
});
