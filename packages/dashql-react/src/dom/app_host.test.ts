import {afterEach, describe, expect, it} from 'vitest';

import {isDesktopHost} from './app_host.js';

const host = globalThis as { dashqlHost?: object };

describe('application host detection', () => {
    afterEach(() => {
        delete host.dashqlHost;
    });

    it('detects the web host', () => {
        expect(isDesktopHost()).toBe(false);
    });

    it('detects the desktop host by its bridge', () => {
        host.dashqlHost = {kind: 'tauri'};
        expect(isDesktopHost()).toBe(true);
    });
});
