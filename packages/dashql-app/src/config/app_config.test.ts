import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestLogger } from '@akohn/dashql/platform/testing/test_logger';

import { CONFIG_URL, downloadAppConfig } from './app_config.js';

describe('App config', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('can be parsed', async () => {
        const response = await fetch('/static/config.json');
        expect(response.ok).toBe(true);
        await expect(response.json()).resolves.toBeTypeOf('object');
    });

    // The file of the deployment, not a copy that the build inlined
    it('downloads the config that the deployment serves', async () => {
        const fetch = vi.spyOn(globalThis, 'fetch');
        await downloadAppConfig(new TestLogger());
        expect(CONFIG_URL.protocol).not.toBe('data:');
        expect(new URL(String(fetch.mock.calls[0][0])).href).toBe(new URL('/static/config.json', document.baseURI).href);
    });

    it('fails to download with the status of a failed response', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 404 }));
        await expect(downloadAppConfig(new TestLogger())).rejects.toThrow('failed with status 404');
    });
});
