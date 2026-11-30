// vi.waitFor of the tests in Node, the one of the browser tests (packages/dashql-app/src/tests/vitest_compat.ts): the
// conditions of the tests wait for Hyper and the file system, which take seconds on a loaded host, so it waits 10s by
// default, and it checks once more after the timeout, also when a check takes long.
import { vi } from 'vitest';

// The timers of the process, also while a test fakes them
const realSetTimeout = globalThis.setTimeout;
const realNow = performance.now.bind(performance);

/// Call the callback until it doesn't throw or reject, its last error after the timeout. The timeout counts the time
/// the process could run: a stalled event loop delays the waits, but the code under test needs its own timer turns after
/// the stall, so a wait counts at most its delay and 50ms. Without an interval the retries start at once and back off;
/// under fake timers, like vi.waitFor, every check advances the fake clock by the interval.
vi.waitFor = async function waitFor(callback, options = {}) {
    const { interval, timeout = 10_000 } = typeof options === 'number' ? { interval: undefined, timeout: options } : options;
    let delay = interval ?? 0;
    let elapsed = 0;
    for (;;) {
        if (vi.isFakeTimers()) vi.advanceTimersByTime(interval ?? 50);
        try {
            return await callback();
        } catch (error) {
            if (elapsed >= timeout) throw error;
        }
        const waitStart = realNow();
        await new Promise(resolve => realSetTimeout(resolve, delay));
        elapsed += Math.min(realNow() - waitStart, delay + 50);
        if (interval == null) delay = Math.min(Math.max(delay * 2, 1), 10);
    }
};
