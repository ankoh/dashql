import { describe, expect, it } from 'vitest';

import { browserOf } from './app_telemetry.js';

describe('browserOf', () => {
    it('takes the family and the major version from the brands of Chromium', () => {
        const brands = [{ brand: 'Not)A;Brand', version: '99' }, { brand: 'Google Chrome', version: '142' }, { brand: 'Chromium', version: '142' }];
        expect(browserOf('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36', brands))
            .toEqual({ browser: 'chrome', version: 142 });
        expect(browserOf('', [{ brand: 'Microsoft Edge', version: '141' }, { brand: 'Chromium', version: '141' }]))
            .toEqual({ browser: 'edge', version: 141 });
    });

    it('parses the user agent without brands', () => {
        expect(browserOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:145.0) Gecko/20100101 Firefox/145.0', []))
            .toEqual({ browser: 'firefox', version: 145 });
        expect(browserOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1', []))
            .toEqual({ browser: 'safari', version: 26 });
        expect(browserOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0', []))
            .toEqual({ browser: 'edge', version: 141 });
    });

    it('names no version where the user agent has none', () => {
        // The web view of the desktop and iOS apps
        expect(browserOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)', []))
            .toEqual({ browser: 'other', version: null });
        // Chrome on iOS names its own token, not the version of Safari
        expect(browserOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/142.0.0.0 Mobile/15E148 Safari/604.1', []))
            .toEqual({ browser: 'safari', version: null });
    });
});
