import type * as React from 'react';
import { flushSync } from 'react-dom';

// The timer of the page, also when a test installs fake timers after this module loaded
const realSetTimeout = globalThis.setTimeout.bind(globalThis);

/// The tests run on this act in every build, also where React brings its own.
/// Production React has no act. The act of development React renders the updates of a scope only when the outermost
/// scope ends, so nested calls see nothing yet, and a test that hangs inside a scope stops the rendering of the tests
/// after it. The tests would pass in the bundle and fail on the dev server.
/// This act is flushSync: it renders the sync lane, the updates of its callback and of discrete events (click, input,
/// keydown) that it dispatches, and the passive effects of that commit. Everything else renders later in a task of
/// React's Scheduler: an update after an await, the update of an effect, a transition, a deferred value, a continuous
/// event (pointermove), a resolved promise of Suspense. Check those with waitForRender, on a state that the old render
/// can't satisfy.
function flushSyncAct<T>(callback: () => T | Promise<T>): T | Promise<T> {
    let result!: T | Promise<T>;
    flushSync(() => {
        result = callback();
    });
    if (result && typeof (result as Promise<T>).then === 'function') {
        return Promise.resolve(result).then(resolved => {
            flushSync(() => {});
            return resolved;
        });
    }
    flushSync(() => {});
    return result;
}

export const act = flushSyncAct as typeof React.act;

/// Wait until a rendered state holds. Every attempt waits for a timer of the page, the tasks of the Scheduler that are
/// due run before it, and renders the sync lane.
export async function waitForRender(rendered: () => void): Promise<void> {
    for (let attempt = 1; ; ++attempt) {
        await act(async () => { await new Promise(resolve => realSetTimeout(resolve, 10)); });
        try {
            rendered();
            return;
        } catch (error) {
            if (attempt >= 1000) throw error;
        }
    }
}
