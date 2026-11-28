import {afterEach, describe, expect, it} from 'vitest';

import {AppHost, getAppHost, getStartupHost, isDesktopHost} from './app_host.js';

const host = globalThis as { dashqlHost?: object };

describe('application host detection', () => {
    afterEach(() => {
        delete host.dashqlHost;
    });

    it('detects the web host', () => {
        expect(getAppHost()).toBe(AppHost.WEB);
        expect(isDesktopHost()).toBe(false);
    });

    it('detects Electron as the desktop host', () => {
        host.dashqlHost = {kind: 'electron'};
        expect(getAppHost()).toBe(AppHost.NATIVE);
        expect(isDesktopHost()).toBe(true);
    });

    it('reports the kind of the host at startup', () => {
        expect(getStartupHost()).toBe('web');
        host.dashqlHost = {kind: 'tauri'};
        expect(getStartupHost()).toBe('tauri');
    });
});
