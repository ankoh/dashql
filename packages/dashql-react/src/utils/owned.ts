import * as React from 'react';

interface Held {
    cleanup: () => void;
    pending: ReturnType<typeof setTimeout> | null;
}

/// A `useEffect` that runs once, for a component that owns something until it unmounts, e.g. a database.
///
/// React may run the cleanup and the effect again without an unmount: StrictMode, Fast Refresh, an Activity that hides
/// the component. So the cleanup waits for a task, and if the effect runs again before that, the cleanup is skipped and
/// the first setup stays. Only an unmount releases. An effect that runs after the cleanup ran sets up anew.
///
/// It is a layout effect, so that a provider is set up again before the effects of its children use it.
export function useOwnedEffect(effect: () => () => void): void {
    const setup = React.useEffectEvent(effect);
    const held = React.useRef<Held | null>(null);
    React.useLayoutEffect(() => {
        let owned = held.current;
        if (owned?.pending != null) {
            clearTimeout(owned.pending);
            owned.pending = null;
        } else {
            owned = { cleanup: setup(), pending: null };
            held.current = owned;
        }
        const current = owned;
        return () => {
            current.pending = setTimeout(() => {
                held.current = null;
                current.cleanup();
            }, 0);
        };
    }, []);
}

/// Release a value that a component created for its renders, e.g. a script session in a memo, once the component no
/// longer uses it: after the value changed or the component unmounted. Like `useOwnedEffect`, the release waits for a
/// task and is skipped if the effect runs again with the same value before (StrictMode, Fast Refresh).
export function useOwnedValue<T>(value: T | null, release: (value: T) => void): void {
    const releaseValue = React.useEffectEvent(release);
    const pending = React.useRef(new Map<T, ReturnType<typeof setTimeout>>());
    React.useLayoutEffect(() => {
        if (value == null) return;
        const timers = pending.current;
        clearTimeout(timers.get(value));
        timers.delete(value);
        return () => {
            timers.set(value, setTimeout(() => {
                timers.delete(value);
                releaseValue(value);
            }, 0));
        };
    }, [value]);
}
