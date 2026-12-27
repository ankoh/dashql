import { describe, expect, it, vi } from 'vitest';

import { loadInNewProcess } from './new_process.js';

const OUT_OF_MEMORY = new Error('RangeError: Out of memory');

function page(type: NavigationTimingType, overrides: object = {}) {
    const replace = vi.fn();
    const window = {};
    Object.assign(window, { top: window });
    const scope = {
        window,
        performance: { getEntriesByType: () => [{ type }] },
        location: { pathname: '/shell', search: '?a=1', hash: '#script=x%20y', replace },
        ...overrides,
    } as unknown as typeof globalThis;
    return { replace, scope };
}

describe('loadInNewProcess', () => {
    it('leaves a reloaded page without memory, with the URL to come back to', () => {
        const { replace, scope } = page('reload');
        expect(loadInNewProcess(OUT_OF_MEMORY, scope)).toBe(true);
        expect(replace).toHaveBeenCalledExactlyOnceWith('/static/new_process.html#%2Fshell%3Fa%3D1%23script%3Dx%2520y');
    });

    it('stays on a page that came back, on other errors, in frames and in native hosts', () => {
        const stays = (error: unknown, { replace, scope }: ReturnType<typeof page>) => {
            expect(loadInNewProcess(error, scope)).toBe(false);
            expect(replace).not.toHaveBeenCalled();
        };
        stays(OUT_OF_MEMORY, page('navigate'));
        stays(new Error('engine aborted'), page('reload'));
        stays(OUT_OF_MEMORY, page('reload', { window: { top: {} } }));
        stays(OUT_OF_MEMORY, page('reload', { dashqlHost: {} }));
    });
});
