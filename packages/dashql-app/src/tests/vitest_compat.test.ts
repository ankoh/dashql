import { describe, expect, it, vi } from 'vitest';

import { beginTestFile, endTestFile } from './vitest_compat.js';

const FILE = 'src/tests/vitest_compat.test.ts';
const STUB = '__DASHQL_TOP_LEVEL_STUB__';

function stubValue(): unknown {
    return (globalThis as Record<string, unknown>)[STUB];
}

vi.stubGlobal(STUB, 'top level');

describe('stubGlobal of the browser tests', () => {
    it('applies a stub of the top level of a file to its tests', () => {
        expect(stubValue()).toBe('top level');
    });

    it('removes the stubs at the end of a file and applies the top level stubs again to its next run', () => {
        vi.stubGlobal('__DASHQL_TEST_STUB__', 'test');
        endTestFile();
        expect(stubValue()).toBeUndefined();
        expect(STUB in globalThis).toBe(false);
        expect('__DASHQL_TEST_STUB__' in globalThis).toBe(false);

        beginTestFile(FILE);
        expect(stubValue()).toBe('top level');
    });
});

describe('the timers of the browser tests', () => {
    it('fakes the timers but not the microtasks, and vi.waitFor advances the fake clock', async () => {
        vi.useFakeTimers();
        try {
            let fired = false;
            setTimeout(() => { fired = true; }, 200);
            // The promises of the tests run on microtasks
            await new Promise<void>(resolve => queueMicrotask(resolve));
            await vi.waitFor(() => expect(fired).toBe(true));
        } finally {
            vi.useRealTimers();
        }
    });

    it('fakes only the timers that the options name', () => {
        const realSetInterval = globalThis.setInterval;
        const realSetTimeout = globalThis.setTimeout;
        vi.useFakeTimers({ toFake: ['setTimeout'] });
        try {
            expect(globalThis.setTimeout).not.toBe(realSetTimeout);
            expect(globalThis.setInterval).toBe(realSetInterval);
        } finally {
            vi.useRealTimers();
        }
    });

    it('restores the timers, the spies and navigator at the end of a file', () => {
        const realSetTimeout = globalThis.setTimeout;
        const info = console.info;
        vi.useFakeTimers();
        vi.spyOn(console, 'info').mockImplementation(() => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.resolve() } });
        expect(endTestFile()).toBeNull();
        expect(globalThis.setTimeout).toBe(realSetTimeout);
        expect(vi.isFakeTimers()).toBe(false);
        expect(console.info).toBe(info);
        expect(Object.getOwnPropertyNames(navigator)).not.toContain('clipboard');
        beginTestFile(FILE);
    });

    it('fails a file that leaves elements in the body, and removes them', () => {
        document.body.appendChild(document.createElement('section'));
        expect(endTestFile()?.message).toContain('left 1 elements in the body');
        expect(document.querySelector('body > section')).toBeNull();
        beginTestFile(FILE);
    });
});
