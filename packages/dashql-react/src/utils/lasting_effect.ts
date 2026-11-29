import * as React from 'react';

/// The effect of a component that owns something until it unmounts, see `useLastingEffect`
export interface LastingEffect {
    /// The waiting cleanup, resolves once it ran or was skipped; null when no cleanup waits
    pendingCleanup(): Promise<void> | null;
}

interface Held {
    cleanup: () => void;
    pending: { timer: ReturnType<typeof setTimeout>; settled: Promise<void>; settle: () => void } | null;
}

/// A `useEffect` that runs once, for a component that owns something until it unmounts, e.g. a database.
///
/// React may run the cleanup and the effect again without an unmount: StrictMode, Fast Refresh, an Activity that hides
/// the component. So the cleanup waits for a task, and if the effect runs again before that, the cleanup is skipped and
/// the first setup stays. Only an unmount releases. An effect that runs after the cleanup ran sets up anew.
///
/// It is a layout effect, so that a provider is set up again before the effects of its children use it.
export function useLastingEffect(effect: () => () => void): LastingEffect {
    const setup = React.useEffectEvent(effect);
    const held = React.useRef<Held | null>(null);
    React.useLayoutEffect(() => {
        let owned = held.current;
        if (owned?.pending != null) {
            clearTimeout(owned.pending.timer);
            owned.pending.settle();
            owned.pending = null;
        } else {
            owned = { cleanup: setup(), pending: null };
            held.current = owned;
        }
        const current = owned;
        return () => {
            let settle!: () => void;
            const settled = new Promise<void>(resolve => { settle = resolve; });
            const timer = setTimeout(() => {
                current.pending = null;
                if (held.current === current) held.current = null;
                try {
                    current.cleanup();
                } finally {
                    settle();
                }
            }, 0);
            current.pending = { timer, settled, settle };
        };
    }, []);
    return React.useMemo(() => ({ pendingCleanup: () => held.current?.pending?.settled ?? null }), []);
}
