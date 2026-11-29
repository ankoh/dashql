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

/// Release a value that a component holds for its renders, e.g. a shell that an effect created into its state, once the
/// component no longer uses it: after the value changed or the component unmounted. Like `useOwnedEffect`, the release waits for a
/// task and is skipped if the effect runs again with the same value before (StrictMode, Fast Refresh).
///
/// It is a passive effect: the children get the value as a prop and may use it in their passive effects, e.g. a
/// ResizeObserver on the view of a shell. React may flush the passive effects of a commit after a task, so a release
/// timed from a layout cleanup could run before the children's passive cleanups let go of the value. Timed from a
/// passive cleanup, it runs after all cleanups of the commit.
export function useOwnedValue<T>(value: T | null, release: (value: T) => void): void {
    const releaseValue = React.useEffectEvent(release);
    const pending = React.useRef(new Map<T, ReturnType<typeof setTimeout>>());
    React.useEffect(() => {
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

/// What `useOwnedResource` created for its deps
interface Resource<T> {
    deps: React.DependencyList;
    value: T;
    released: boolean;
}

const sameDeps = (a: React.DependencyList, b: React.DependencyList) =>
    a.length === b.length && a.every((dep, i) => Object.is(dep, b[i]));

/// A value that a component creates for its deps and owns until they change or it unmounts, e.g. a script session on a
/// catalog. A render never creates it, StrictMode renders twice: a layout effect creates it, so it is null in the first
/// render and in a render whose deps changed, and the next render before the paint has it. The release waits for a task
/// like `useOwnedValue`; an effect that runs again before it keeps the value, one that runs after it creates anew.
export function useOwnedResource<T>(create: () => T, release: (value: T) => void, deps: React.DependencyList): T | null {
    const createValue = React.useEffectEvent(create);
    const [held, setHeld] = React.useState<Resource<T> | null>(null);
    // What the effects created last, an effect that runs again before the next render keeps it
    const created = React.useRef<Resource<T> | null>(null);
    // A caller passes a new list of deps with every render, the effect compares their elements
    React.useLayoutEffect(() => {
        const last = created.current;
        if (last == null || last.released || !sameDeps(last.deps, deps)) {
            created.current = { deps, value: createValue(), released: false };
        }
        if (held !== created.current) setHeld(created.current);
    }, [deps, held]);
    const owned = held != null && !held.released ? held : null;
    useOwnedValue(owned, resource => {
        resource.released = true;
        release(resource.value);
    });
    return owned != null && sameDeps(owned.deps, deps) ? owned.value : null;
}
