import * as React from 'react';
import * as core from '@akohn/dashql';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { CloudSharePanel, cloudPreviewLink, type CloudLinkTarget, type CloudPreviewLink } from './cloud_share_overlay.js';
import type { CloudInstallation } from './cloud_store_schema.js';

// Share as URL of a preview: the link names the cloud by its params, its name and its store, the published workbook,
// and the version only when it opens that one

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;
let dql: core.DashQL;
beforeAll(async () => {
    dql = await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED });
});

const STORE_ID = '0f0e0d0c-0b0a-4908-8706-050403020100';
const LINK = {
    workbookId: 'c0ffee00-0000-4000-8000-000000000001',
    versionId: 'c0ffee00-0000-4000-8000-000000000011',
    connectionId: 'cloud',
    preview: true,
};
const PARAMS = { hyper: { protocol: 'V3_HTTP', endpoint: 'https://hyper.example.com', metadata: { authorization: 'secret' } } };

function cloud(options: { localCloud?: boolean; storeId?: string | null } = {}) {
    return {
        connection: { params: PARAMS, name: 'Team', localCloud: options.localCloud ?? false } as unknown as ConnectionState,
        installation: { storeId: options.storeId === undefined ? STORE_ID : options.storeId } as CloudInstallation,
    };
}

/// The link that a URL carries, on the app at dashql.app
function readURL(url: string | null) {
    expect(url).not.toBeNull();
    const parsed = new URL(url!);
    expect(parsed.origin).toBe('https://dashql.app');
    return dql.readCloudLink(parsed.pathname, parsed.searchParams.get('cloud'))!;
}

describe('cloudPreviewLink', () => {
    it('links the latest version of the published workbook in its store', () => {
        const shared = cloudPreviewLink(dql, cloud(), LINK, 'latest', 'https://dashql.app');
        expect(shared.error).toBeNull();
        expect(new URL(shared.url!).pathname).toBe(`/clouds/${STORE_ID}/workbooks/${LINK.workbookId}`);
        expect(readURL(shared.url)).toEqual({
            storeId: STORE_ID, workbookId: LINK.workbookId, connection: dql.sanitizeConnectionParams(PARAMS, false), name: 'Team',
        });
        expect(shared.url).not.toContain('secret');
    });

    it('links the version of the preview in the store of the preview', () => {
        const otherStore = 'f0f0f0f0-0000-4000-8000-000000000000';
        const shared = cloudPreviewLink(dql, cloud({ storeId: null }), { ...LINK, storeId: otherStore }, 'version', 'http://localhost:9002');
        const parsed = new URL(shared.url!);
        expect(parsed.origin).toBe('http://localhost:9002');
        expect(dql.readCloudLink(parsed.pathname, parsed.searchParams.get('cloud'))).toMatchObject({ storeId: otherStore, versionId: LINK.versionId });
    });

    it('links a workbook of the local cloud, which opens only in this browser', () => {
        const shared = cloudPreviewLink(dql, cloud({ localCloud: true }), LINK, 'latest', 'https://dashql.app');
        expect(shared).toMatchObject({ error: null, local: true });
        expect(readURL(shared.url).storeId).toBe(STORE_ID);
    });

    it('says why there is no link', () => {
        expect(cloudPreviewLink(dql, null, LINK, 'latest', 'https://dashql.app'))
            .toEqual({ url: null, error: 'The cloud of the published workbook is gone.', local: false });
        expect(cloudPreviewLink(dql, cloud({ storeId: null }), LINK, 'latest', 'https://dashql.app'))
            .toEqual({ url: null, error: expect.stringContaining('update DashQL in the cloud'), local: false });
        expect(cloudPreviewLink(dql, cloud(), { ...LINK, workbookId: 'one' }, 'latest', 'https://dashql.app'))
            .toEqual({ url: null, error: expect.stringContaining('the workbook of the cloud link is no UUID'), local: false });
    });
});

describe('CloudSharePanel', () => {
    let root: ReturnType<typeof createTestRoot> | null = null;
    afterEach(() => {
        root?.unmount();
        root = null;
    });

    function render(link: CloudPreviewLink, target: CloudLinkTarget, setTarget = vi.fn()) {
        root = createTestRoot();
        root.render(<CloudSharePanel link={link} target={target} setTarget={setTarget} />);
        return root.container;
    }

    it('shows the link and switches what it opens', () => {
        const setTarget = vi.fn();
        const container = render({ url: 'https://dashql.app/?cloud=abc', error: null, local: false }, 'latest', setTarget);
        expect(container.querySelector('[data-testid="cloud-share-hint"]')!.textContent).toContain('with their own account');
        expect(container.querySelector<HTMLInputElement>('input[aria-label="Cloud link"]')!.value).toBe('https://dashql.app/?cloud=abc');
        const segments = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="cloud-share-target"] button')];
        expect(segments.map(button => button.textContent)).toEqual(['Latest', 'This Version']);
        expect(segments[0].getAttribute('aria-current')).toBe('true');
        act(() => segments[1].click());
        expect(setTarget).toHaveBeenCalledWith('version');
    });

    it('says why there is no link', () => {
        const container = render({ url: null, error: 'No link here.', local: false }, 'latest');
        expect(container.querySelector('[data-testid="cloud-share-error"]')!.textContent).toBe('No link here.');
        expect(container.querySelector('input[aria-label="Cloud link"]')).toBeNull();
    });

    it('says that the link of a local cloud opens only in this browser', () => {
        const container = render({ url: 'https://dashql.app/?cloud=abc', error: null, local: true }, 'latest');
        expect(container.querySelector<HTMLInputElement>('input[aria-label="Cloud link"]')!.value).toBe('https://dashql.app/?cloud=abc');
        expect(container.querySelector('[data-testid="cloud-share-hint"]')!.textContent).toContain('opens them only here');
    });
});
