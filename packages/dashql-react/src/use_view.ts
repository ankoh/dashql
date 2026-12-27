import * as React from 'react';
import type * as core from '@akohn/dashql';

import type { Runtime } from '@akohn/dashql/runtime';
import type { StoreView } from '@akohn/dashql/runtime/store/runtime_store';

// The runtime of the components and how the hooks read a view of it. The module stays inside the package: components
// read the views through the named hooks of `hooks.ts` and through the models.

const RUNTIME_CTX = React.createContext<Runtime | null>(null);

/// Provide a runtime to the components below, the RuntimeProvider provides the one of the app
export const RuntimeContextProvider = RUNTIME_CTX.Provider;

/// The runtime of the provider above: its commands, its store and its platform. Throws without one.
export function useRuntime(): Runtime {
    const runtime = React.useContext(RUNTIME_CTX);
    if (runtime == null) throw new Error('the runtime needs a provider, e.g. RuntimeContextProvider');
    return runtime;
}

export const NO_SUBSCRIPTION = () => () => { };

/// The view of a slice, null without one: the view as the runtime returns it, or the projection of the store for the
/// workbooks, the scripts, the derived views and the queries. The component renders again when the slice changes.
///
/// With `select` it returns a part of the view, e.g. the report of one script in the derived view of its workbook.
/// `select` gets the view, null without one. The component renders again only when the selected value changes: select a
/// part that keeps its identity while it is unchanged, the projections of the store keep them (`share`), or a primitive.
export function useView<K extends core.ViewKind>(kind: K, id: core.ViewId<K> | null | undefined): StoreView<K> | null;
export function useView<K extends core.ViewKind, T>(kind: K, id: core.ViewId<K> | null | undefined, select: (view: StoreView<K> | null) => T): T;
export function useView<K extends core.ViewKind>(
    kind: K,
    id: core.ViewId<K> | null | undefined,
    select?: (view: StoreView<K> | null) => unknown,
): unknown {
    const { store } = useRuntime();
    const subscribe = React.useMemo(
        () => id == null ? NO_SUBSCRIPTION : (listener: () => void) => store.subscribe(kind, id, listener),
        [store, kind, id],
    );
    const getSnapshot = () => {
        const view = id == null ? null : store.get(kind, id);
        return select == null ? view : select(view);
    };
    return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
