import type * as React from 'react';
import { flushSync } from 'react-dom';
// @ts-expect-error The Scheduler of React ships no types, the parts that act uses are typed below
import * as untypedScheduler from 'scheduler';

/// A task of the Scheduler with the id that it counts up for every task it schedules
interface SchedulerTask {
    id: number;
}
const scheduler = untypedScheduler as {
    unstable_IdlePriority: number;
    unstable_scheduleCallback(priority: number, callback: () => void): SchedulerTask;
};

// The timer of the page, also when a test installs fake timers after this module loaded
const realSetTimeout = globalThis.setTimeout.bind(globalThis);

/// The ids of the probes of every act, the acts that run at the same time schedule probes between those of the others
const probeIds = new Set<number>();

/// An idle task of the Scheduler and the promise of its run. The Scheduler runs its tasks by priority and an idle task
/// last, so when it runs, every task of React that was scheduled before it ran.
function scheduleIdleProbe(): { task: SchedulerTask; ran: Promise<void> } {
    let resolve!: () => void;
    const ran = new Promise<void>(r => { resolve = r; });
    const task = scheduler.unstable_scheduleCallback(scheduler.unstable_IdlePriority, resolve);
    probeIds.add(task.id);
    return { task, ran };
}

/// Whether React scheduled a task between two probes, a probe of another act is none
function scheduledBetween(first: SchedulerTask, last: SchedulerTask): boolean {
    for (let id = first.id + 1; id < last.id; ++id) {
        if (!probeIds.has(id)) return true;
    }
    return false;
}

/// Wait for a message task: the microtasks before it have run
function nextMessage(): Promise<void> {
    return new Promise<void>(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
            channel.port1.close();
            resolve();
        };
        channel.port2.postMessage(null);
    });
}

/// Run the work of React until it schedules no more.
/// flushSync renders only the sync lane. An update after an await gets the default lane, the update of a passive
/// effect too, a pointermove the continuous one: React schedules them in a microtask as tasks of the Scheduler, which
/// runs them in message tasks, and the passive effects of their commits in a task after them. The Scheduler counts the
/// ids of its tasks up, so when only probes lie between a probe and the one before, React scheduled nothing between
/// the two, and the probe before ran after every task scheduled before it.
async function drainScheduler(): Promise<void> {
    let probe = scheduleIdleProbe();
    for (let round = 1; ; ++round) {
        await probe.ran;
        // The microtasks of the last task schedule their work, e.g. the render of an update of an effect
        await nextMessage();
        const next = scheduleIdleProbe();
        if (!scheduledBetween(probe.task, next.task)) return;
        if (round >= 1000) {
            throw new Error('React still schedules work after 1000 rounds of act, does an effect update the state on every render?');
        }
        probe = next;
    }
}

/// The tests run on this act in every build, also where React brings its own.
/// Production React has no act. The act of development React renders the updates of a scope only when the outermost
/// scope ends, so nested calls see nothing yet, and a test that hangs inside a scope stops the rendering of the tests
/// after it. The tests would pass in the bundle and fail on the dev server.
/// The sync act renders the sync lane only, a sync function can't wait for the Scheduler. The async act also runs what
/// React scheduled until it schedules no more, so the updates after an await and the passive effects are committed when
/// it returns. It doesn't wait for work outside React, a promise, a timer, a worker: wait for that with waitForRender.
function flushSyncAct<T>(callback: () => T | Promise<T>): T | Promise<T> {
    let result!: T | Promise<T>;
    flushSync(() => {
        result = callback();
    });
    if (result && typeof (result as Promise<T>).then === 'function') {
        return Promise.resolve(result).then(async resolved => {
            flushSync(() => {});
            await drainScheduler();
            return resolved;
        });
    }
    flushSync(() => {});
    return result;
}

export const act = flushSyncAct as typeof React.act;

/// Wait until a rendered state holds, every attempt renders the pending updates first.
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

/// Wait until React has rendered the updates of continuous events (pointermove, pointerover, pointerout, ...), which
/// React renders in a task of the Scheduler
export async function flushContinuousUpdates(): Promise<void> {
    await act(async () => {});
}
