import {afterEach, describe, expect, it} from 'vitest';

import {isNativeHost, isMacDesktopHost, isPhone} from './app_host.js';

const host = globalThis as { dashqlHost?: object };

describe('application host detection', () => {
    afterEach(() => {
        delete host.dashqlHost;
    });

    it('detects the web host', () => {
        expect(isNativeHost()).toBe(false);
        expect(isMacDesktopHost()).toBe(false);
    });

    it('detects the desktop host on macOS by the platform of its bridge', () => {
        host.dashqlHost = {kind: 'tauri', platform: 'macos'};
        expect(isNativeHost()).toBe(true);
        expect(isMacDesktopHost()).toBe(true);
    });

    it('tells the iOS host from macOS by the platform of its bridge', () => {
        host.dashqlHost = {kind: 'tauri', platform: 'ios'};
        expect(isNativeHost()).toBe(true);
        expect(isMacDesktopHost()).toBe(false);
    });
});

describe('smartphone detection', () => {
    const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
    const ANDROID_PHONE = 'Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0';
    const ANDROID_TABLET = 'Mozilla/5.0 (Android 14; Tablet; rv:132.0) Gecko/132.0 Firefox/132.0';
    const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

    // The browser keeps `navigator` on the prototype of the window, the own property shadows it until it is deleted
    function withNavigator(nav: object, check: () => void) {
        const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
        Object.defineProperty(globalThis, 'navigator', {value: nav, configurable: true});
        try {
            check();
        } finally {
            if (original) Object.defineProperty(globalThis, 'navigator', original);
            else delete (globalThis as {navigator?: unknown}).navigator;
        }
    }

    it('detects phones by the user agent', () => {
        withNavigator({userAgent: IPHONE}, () => expect(isPhone()).toBe(true));
        withNavigator({userAgent: ANDROID_PHONE}, () => expect(isPhone()).toBe(true));
        withNavigator({userAgent: ANDROID_TABLET}, () => expect(isPhone()).toBe(false));
        withNavigator({userAgent: MAC}, () => expect(isPhone()).toBe(false));
    });

    it('prefers the mobile flag of Chromium', () => {
        withNavigator({userAgent: ANDROID_PHONE, userAgentData: {mobile: false}}, () => expect(isPhone()).toBe(false));
        withNavigator({userAgent: MAC, userAgentData: {mobile: true}}, () => expect(isPhone()).toBe(true));
    });

    it('leaves the navigator of the browser in place', () => {
        const nav = globalThis.navigator;
        withNavigator({userAgent: IPHONE}, () => expect(globalThis.navigator).not.toBe(nav));
        expect(globalThis.navigator).toBe(nav);
    });
});
