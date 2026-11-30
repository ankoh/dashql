import type { RuntimePlatform } from '../runtime.js';

/// The next task of the event loop, the tasks that the runtime spawned run until they wait again
const nextTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/// A clock whose sleeps only the test ends, so that it waits for no delay of the runtime: the pause after typing, the
/// debounce of the storage, the retry of a write. A test that misses an `elapse()` fails in every run, not only when a
/// real timer is late under load. A sleep of no time ends in the next task, the runtime yields with it.
export class TestClock {
    private readonly sleeping = new Set<() => void>();

    /// The clock of the platform of the runtime
    readonly clock: RuntimePlatform['clock'] = {
        now: () => Date.now(),
        sleep: ms => new Promise<void>(resolve => {
            if (ms <= 0) {
                setTimeout(resolve, 0);
                return;
            }
            const wake = () => {
                this.sleeping.delete(wake);
                resolve();
            };
            this.sleeping.add(wake);
        }),
    };

    /// End every sleep that the runtime waits in now, as if its time passed, and let the tasks that wake up run
    async elapse(): Promise<void> {
        await nextTask();
        for (const wake of [...this.sleeping]) wake();
        await nextTask();
    }
}
