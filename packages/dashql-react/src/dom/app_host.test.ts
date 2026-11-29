import {afterEach, describe, expect, it} from 'vitest';

import {isDesktopHost, isMacDesktopHost} from './app_host.js';

const host = globalThis as { dashqlHost?: object };

describe('application host detection', () => {
    afterEach(() => {
        delete host.dashqlHost;
    });

    it('detects the web host', () => {
        expect(isDesktopHost()).toBe(false);
        expect(isMacDesktopHost()).toBe(false);
    });

    it('detects the desktop host on macOS by its bridge', () => {
        host.dashqlHost = {kind: 'tauri', updates: {}};
        expect(isDesktopHost()).toBe(true);
        expect(isMacDesktopHost()).toBe(true);
    });

    it('tells the iOS host from macOS by the updates it lacks', () => {
        host.dashqlHost = {kind: 'tauri'};
        expect(isDesktopHost()).toBe(true);
        expect(isMacDesktopHost()).toBe(false);
    });
});
