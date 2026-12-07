import * as React from 'react';
import type * as arrow from 'apache-arrow';
import type * as core from '@akohn/dashql';

import type { Runtime, Settled } from '@akohn/dashql/runtime';
import type { StoreView } from '@akohn/dashql/runtime/store/runtime_store';
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import type { EmbeddedClientContext, EmbeddedComputeDatabase } from '@akohn/dashql/platform/embedded_database';
import type { QueryExecutionState } from '@akohn/dashql/platform/query/query_execution_state';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import type { ScriptReferenceReport } from '@akohn/dashql/platform/workbook/script_reference_check';
import type { WorkbookInput } from '@akohn/dashql/platform/workbook/workbook_inputs';
import type { ScriptData, ScriptDataMap, WorkbookDerived, WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { useOwnedEffect } from './utils/owned.js';

// The hooks of the runtime (docs/design/dashql_runtime.md), shared by the app and other hosts of the runtime. A component reads the view of a slice, which renders it
// again when that slice changes and no other, dispatches an action to a slice and resolves the tables of a view by
// their handles. The views come from the store of the runtime, never from the module. The commands are methods of the
// runtime (`useRuntime()`), the hooks below that call them resolve the runtime when their function is called: a test
// may render a component without a runtime as long as it doesn't call them.

const LOG_CTX = 'runtime';

const RUNTIME_CTX = React.createContext<Runtime | null>(null);

/// Provide a runtime to the components below, the RuntimeProvider provides the one of the app
export const RuntimeContextProvider = RUNTIME_CTX.Provider;

/// The runtime of the provider above: its commands, its store and its platform. Throws without one.
export function useRuntime(): Runtime {
    const runtime = React.useContext(RUNTIME_CTX);
    if (runtime == null) throw new Error('the runtime needs a provider, e.g. RuntimeContextProvider');
    return runtime;
}

/// The runtime of the provider above, null without one. Hooks that call the runtime only when their function is
/// called use it, a test may render a component without a runtime as long as it doesn't call them.
export function useOptionalRuntime(): Runtime | null {
    return React.useContext(RUNTIME_CTX);
}

/// A runtime that a component creates and owns. The first render creates it, the component keeps it in a ref, and
/// `useOwnedEffect` destroys it after the component unmounted: StrictMode and Fast Refresh keep the same runtime
/// instead of leaving the app on a destroyed one.
export function useOwnedRuntime(create: () => Runtime): Runtime {
    const owned = React.useRef<Runtime | null>(null);
    if (owned.current == null) owned.current = create();
    useOwnedEffect(() => {
        const runtime = owned.current;
        return () => {
            if (runtime == null) return;
            if (owned.current === runtime) owned.current = null;
            void runtime.destroy().catch(error => {
                runtime.logger.error('Failed to stop the runtime', { error: stringifyError(error) }, LOG_CTX);
            });
        };
    });
    return owned.current;
}

const NO_SUBSCRIPTION = () => () => { };

/// A part of the view of a slice, e.g. the report of one script in the derived view of its workbook: `useSyncExternalStore`
/// with a selector. `select` gets the view, null without one. The component renders again only when the selected value
/// changes, not with every change of the slice: select a part that keeps its identity while it is unchanged, the
/// projections of the store keep them (`share`), or a primitive.
export function useViewSelector<K extends core.ViewKind, T>(
    kind: K,
    id: core.ViewId<K> | null | undefined,
    select: (view: StoreView<K> | null) => T,
): T {
    const runtime = React.useContext(RUNTIME_CTX);
    const store = runtime?.store ?? null;
    const subscribe = React.useMemo(
        () => store == null || id == null ? NO_SUBSCRIPTION : (listener: () => void) => store.subscribe(kind, id, listener),
        [store, kind, id],
    );
    const getSelection = () => select(store == null || id == null ? null : store.get(kind, id));
    return React.useSyncExternalStore(subscribe, getSelection, getSelection);
}

/// The view of a slice, null without one: the view as the runtime returns it, or the projection of the store for the
/// workbooks, the scripts and the derived views. The component renders again when the slice changes.
export function useView<K extends core.ViewKind>(kind: K, id: core.ViewId<K> | null | undefined): StoreView<K> | null {
    return useViewSelector(kind, id, selectView);
}
const selectView = <V,>(view: V): V => view;

/// Read the views of the store when a function is called, e.g. in a handler, without subscribing to them: the
/// component doesn't render again when they change. A read sees the last flush, null without a runtime.
export type ViewReader = <K extends core.ViewKind>(kind: K, id: core.ViewId<K>) => StoreView<K> | null;

/// The reader of the views of the runtime, it keeps its identity with the runtime
export function useViewReader(): ViewReader {
    const runtime = React.useContext(RUNTIME_CTX);
    const store = runtime?.store ?? null;
    return React.useCallback<ViewReader>((kind, id) => store?.get(kind, id) ?? null, [store]);
}

/// The views of every slice of a kind by id, in the order the runtime registered them. The component renders again
/// when any slice of the kind changes: only views that show all of them use it.
function useAll<K extends core.ViewKind>(kind: K): ReadonlyMap<core.ViewId<K>, StoreView<K>> {
    const runtime = React.useContext(RUNTIME_CTX);
    const store = runtime?.store ?? null;
    const subscribe = React.useMemo(() => store == null ? NO_SUBSCRIPTION : (listener: () => void) => store.subscribeKind(kind, listener), [store, kind]);
    const getSnapshot = React.useCallback(() => store?.all(kind) ?? NO_SLICES, [store, kind]);
    return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot) as ReadonlyMap<core.ViewId<K>, StoreView<K>>;
}
const NO_SLICES: ReadonlyMap<never, never> = new Map<never, never>();

/// Dispatch actions to a slice, the actions of its target. The runtime is resolved when the function is called, it logs
/// an action that it refuses. `settled` of the outcome resolves once the store shows the change.
export function useDispatch<T extends core.Target>(target: T | null): (action: core.ActionOf<T>) => Settled {
    const runtime = React.useContext(RUNTIME_CTX);
    const key = target == null ? null : JSON.stringify(target);
    return React.useCallback((action: core.ActionOf<T>) => {
        if (runtime == null) throw new Error('the runtime needs a provider, e.g. RuntimeContextProvider');
        if (key == null) return { ok: false, changed: false, error: 'no target', id: null, settled: Promise.resolve() };
        return runtime.dispatch(JSON.parse(key) as T, action);
    }, [runtime, key]);
}

/// An Arrow table of the runtime by its handle, null without one. A handle names one table for as long as it lives.
export function useTable(handle: number | null | undefined): arrow.Table | null {
    const runtime = React.useContext(RUNTIME_CTX);
    return runtime?.table(handle) ?? null;
}

// The workbooks

/// A workbook, it renders again when the workbook changes, not with the keystrokes of its scripts
export const useWorkbook = (workbookId: string | null | undefined): WorkbookScripts | null => useView('workbook', workbookId);

/// Show a workbook: the first time it is shown, it runs on the embedded Hyper, and the scripts of the other connections
/// show their stored results (docs/design/workbook_results.md). Without a runtime nothing runs.
export function useWorkbookShown(workbookId: string | null | undefined) {
    const runtime = React.useContext(RUNTIME_CTX);
    React.useEffect(() => {
        if (workbookId != null) runtime?.showWorkbook(workbookId);
    }, [runtime, workbookId]);
}
/// A script of a workbook by its key
export const useScript = (scriptKey: number | null | undefined): ScriptData | null => useView('script', scriptKey);
/// What the runtime derives from the scripts of a workbook: the checked references, the dataflow and the inputs
export const useWorkbookDerived = (workbookId: string | null | undefined) => useView('workbookDerived', workbookId);
/// The checked references of a script, from the derived view of its workbook, null without them. The component renders
/// again when the report of the script changes, not with the reports of the other scripts: a report that didn't change
/// keeps its identity.
export function useScriptReferences(workbookId: string | null | undefined, scriptKey: number | null | undefined): ScriptReferenceReport | null {
    return useViewSelector('workbookDerived', workbookId, derived => scriptKey == null ? null : derived?.references.get(scriptKey) ?? null);
}
const selectInputs = (derived: WorkbookDerived | null) => derived?.inputs ?? null;
/// The inputs of a workbook, from its derived view, null without them. The component renders again when the inputs
/// change, not with the references or the dataflow of the scripts.
export const useWorkbookInputs = (workbookId: string | null | undefined): WorkbookInput[] | null => useViewSelector('workbookDerived', workbookId, selectInputs);
/// The list of the workbooks: their ids in the order they were registered with their names, and the workbooks that were
/// refused a load
export const useWorkbookList = (): core.WorkbookListView | null => useView('workbookList', 'root');
/// The workbooks by id, in the order they were registered. The component renders again when a workbook changes, not
/// with the changes of the scripts.
export const useWorkbooks = (): ReadonlyMap<string, WorkbookScripts> => useAll('workbook');

/// The scripts of a workbook by key. The component renders again when a script of the workbook changes, e.g. with
/// every keystroke: only the views that show all scripts at once use it, the others read a script (`useScript`),
/// select what they show (`useViewSelector`) or read the scripts in a handler (`useViewReader`).
export function useWorkbookScriptMap(workbookId: string | null | undefined): ScriptDataMap {
    const runtime = React.useContext(RUNTIME_CTX);
    const store = runtime?.store ?? null;
    const cache = React.useRef<{ keys: readonly number[] | null; scripts: (ScriptData | null)[]; map: ScriptDataMap }>({ keys: null, scripts: [], map: {} });
    const subscribe = React.useMemo(() => {
        if (store == null || workbookId == null) return NO_SUBSCRIPTION;
        return (listener: () => void) => {
            const unsubscribeWorkbook = store.subscribe('workbook', workbookId, listener);
            const unsubscribeScripts = store.subscribeKind('script', listener);
            return () => {
                unsubscribeWorkbook();
                unsubscribeScripts();
            };
        };
    }, [store, workbookId]);
    const getSnapshot = React.useCallback((): ScriptDataMap => {
        const keys = workbookId == null ? null : store?.get('workbook', workbookId)?.scriptKeys ?? null;
        const scripts = (keys ?? []).map(key => store?.get('script', key) ?? null);
        const held = cache.current;
        if (held.keys === keys && held.scripts.length === scripts.length && scripts.every((script, i) => script === held.scripts[i])) {
            return held.map;
        }
        const map: ScriptDataMap = {};
        for (const script of scripts) {
            if (script != null) map[script.scriptKey] = script;
        }
        cache.current = { keys, scripts, map };
        return map;
    }, [store, workbookId]);
    return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/// The scripts whose results are why the result of a script no longer fits it: the scripts upstream that `outdatedBy`
/// of its stored result names, else the script itself
export function outdatedCauses(scriptKey: number, outdatedBy: readonly number[] | null | undefined): readonly number[] {
    return outdatedBy != null && outdatedBy.length > 0 ? outdatedBy : [scriptKey];
}

/// The name of a connection as the list of the connections numbers it, e.g. `Hyper #2`, like the headers of the scripts
/// name the connection; null while the list doesn't hold it
export function listedConnectionName(list: core.ConnectionListView | null, connectionId: string | null): string | null {
    return list?.connections.find(entry => entry.connectionId === connectionId)?.label.name ?? null;
}

/// A script that shows a result that no longer fits it (`resultOutdated` of the script), with the scripts whose results
/// are why, itself or scripts upstream (`outdatedBy` of its stored result), and the connection of the first of them
export interface OutdatedScript {
    readonly scriptKey: number;
    readonly causes: readonly number[];
    readonly connectionId: string;
    /// The name of that connection as the list of the connections numbers it, else its own; null while it is unknown
    readonly connectionName: string | null;
    /// Is that connection not online? Then it is why no run replaced the result.
    readonly offline: boolean;
}
const NO_OUTDATED_SCRIPTS: readonly OutdatedScript[] = [];

/// The scripts of a workbook that show outdated results, in workbook order. The component renders again when that set,
/// their connections or the names and health of these change, not with the keystrokes in the scripts or the queries of
/// the connections.
export function useOutdatedScripts(workbookId: string | null | undefined): readonly OutdatedScript[] {
    const runtime = React.useContext(RUNTIME_CTX);
    const store = runtime?.store ?? null;
    const cache = React.useRef<{ key: string; scripts: readonly OutdatedScript[] }>({ key: '', scripts: NO_OUTDATED_SCRIPTS });
    const subscribe = React.useMemo(() => {
        if (store == null || workbookId == null) return NO_SUBSCRIPTION;
        return (listener: () => void) => {
            const unsubscribes = [
                store.subscribe('workbook', workbookId, listener),
                store.subscribeKind('script', listener),
                store.subscribe('connectionList', 'root', listener),
                store.subscribeKind('connection', listener),
            ];
            return () => unsubscribes.forEach(unsubscribe => unsubscribe());
        };
    }, [store, workbookId]);
    const getSnapshot = React.useCallback((): readonly OutdatedScript[] => {
        const keys = workbookId == null ? null : store?.get('workbook', workbookId)?.scriptKeys ?? null;
        const list = store?.get('connectionList', 'root') ?? null;
        const scripts: OutdatedScript[] = [];
        for (const key of keys ?? []) {
            const script = store?.get('script', key);
            if (script?.resultOutdated !== true) continue;
            const causes = outdatedCauses(key, script.storedResult?.outdatedBy);
            const connectionId = store?.get('script', causes[0])?.connectionId ?? script.connectionId;
            const connection = store?.get('connection', connectionId) ?? null;
            scripts.push({
                scriptKey: key,
                causes,
                connectionId,
                connectionName: listedConnectionName(list, connectionId) ?? connection?.label.name ?? null,
                offline: connection?.connectionHealth !== ConnectionHealth.ONLINE,
            });
        }
        const cacheKey = JSON.stringify(scripts);
        if (cacheKey !== cache.current.key) cache.current = { key: cacheKey, scripts: scripts.length === 0 ? NO_OUTDATED_SCRIPTS : scripts };
        return cache.current.scripts;
    }, [store, workbookId]);
    return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

// The connections

/// The view of a connection, it renders again when the connection changes: when it is set up, saved or refreshed and
/// when a query starts or finishes, not with the progress of a query
export const useConnection = (connectionId: string | null | undefined): ConnectionState | null => useView('connection', connectionId) as ConnectionState | null;
/// The catalog of a connection, null while the runtime holds no such connection. The component renders again when the
/// connection changes and gets a new catalog when the connection got a new one (`catalogId`). A held catalog stays
/// readable after its connection went.
export function useCatalog(connectionId: string | null | undefined): core.DashQLCatalog | null {
    const runtime = React.useContext(RUNTIME_CTX);
    const catalogId = useConnection(connectionId)?.catalogId ?? null;
    return React.useMemo(
        () => runtime == null || connectionId == null || catalogId == null ? null : runtime.catalog(connectionId),
        [runtime, connectionId, catalogId],
    );
}
/// The list of the connections: the ids in the order they were registered, whether they are listed next to the
/// workbooks and their ordinals, and the ids by connector
export const useConnectionList = (): core.ConnectionListView | null => useView('connectionList', 'root');
/// The connections by id, in the order they were registered. The component renders again when a connection changes.
export const useConnections = (): ReadonlyMap<string, ConnectionState> => useAll('connection') as ReadonlyMap<string, ConnectionState>;

/// The views of some connections, e.g. the `connectionIds` of a workbook, null while one of them is unknown or without
/// ids. The list keeps its identity while these connections are unchanged, consumers depend on it in effects: a query
/// on another connection renders the component but returns the same list.
export function useConnectionViews(connectionIds: readonly string[] | null | undefined): ConnectionState[] | null {
    const connections = useConnections();
    let resolved: ConnectionState[] | null = null;
    if (connectionIds != null && connectionIds.length > 0) {
        const views = connectionIds.map(connectionId => connections.get(connectionId));
        if (views.every(view => view != null)) resolved = views as ConnectionState[];
    }
    const latest = React.useRef(resolved);
    const same = latest.current === resolved || (latest.current != null && resolved != null
        && latest.current.length === resolved.length && latest.current.every((connection, i) => connection === resolved[i]));
    if (!same) latest.current = resolved;
    return latest.current;
}

// The queries

/// The view of a query, it renders again when the query changes and no other
export const useQuery = (queryId: number | null | undefined): QueryExecutionState | null => useView('query', queryId) as QueryExecutionState | null;
/// The queries of all histories, it renders again when any query changes, e.g. for the viewer of the query history
export const useAllQueries = (): ReadonlyMap<number, QueryExecutionState> => useAll('query') as ReadonlyMap<number, QueryExecutionState>;

/// The result table of a query, null without one
export function useQueryResultTable(query: QueryExecutionState | null | undefined): arrow.Table | null {
    return useTable(query?.resultTable?.id ?? null);
}

/// Show the profile of a query while the component is mounted: the connector then fetches the plan and its
/// statistics (Trino). Without a runtime nothing is fetched.
export function useQueryProfileDetail(queryId: number | null, enabled = true) {
    const runtime = React.useContext(RUNTIME_CTX);
    React.useEffect(() => {
        if (!enabled || queryId == null || runtime == null) return;
        return runtime.watchProfile(queryId);
    }, [runtime, queryId, enabled]);
}

// The computations

/// The view of the computation of a result
export const useComputation = (tableId: number | null | undefined) => useView('computation', tableId);
/// Dispatch actions to the computation of a result
export const useComputationDispatch = (tableId: number | null | undefined) => useDispatch(tableId == null ? null : { computation: tableId });

/// A table that a host loads and the runtime analyzes as a computation, see useTableComputation()
export type TableComputationState =
    /// Nothing loaded yet
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'failed'; error: string }
    /// Loaded and analyzed as the computation `tableId`
    | { status: 'ready'; tableId: number; table: arrow.Table };

/// Load a table and analyze it as a computation, e.g. for a data table without column plots: the analysis skips the
/// column aggregates, and the queries of the computation run with the client context. A new `load` loads again, null
/// loads nothing. The shown table stays until the next one is analyzed, ordered like it, and then its computation goes.
/// A failed load keeps it. The computation of a load that is replaced before it ends goes when it ends, the shown one
/// when the component unmounts.
export function useTableComputation(load: (() => Promise<arrow.Table>) | null, clientContext: EmbeddedClientContext | null = null): TableComputationState {
    const runtime = useRuntime();
    const [state, setState] = React.useState<TableComputationState>({ status: 'idle' });
    const shown = React.useRef<number | null>(null);
    const release = React.useCallback((tableId: number) => {
        runtime.dispatch({ computation: tableId }, { kind: 'deleteComputation' });
    }, [runtime]);
    React.useEffect(() => () => {
        if (shown.current != null) release(shown.current);
        shown.current = null;
    }, [release]);
    React.useEffect(() => {
        if (load == null) return;
        let current = true;
        setState(state => state.status === 'ready' ? state : { status: 'loading' });
        void (async () => {
            let tableId: number | null = null;
            try {
                const table = await load();
                if (!current) return;
                tableId = runtime.allocateId();
                // An ordering of fields that the table doesn't have is skipped
                const ordering = shown.current == null ? [] : runtime.store.get('computation', shown.current)?.dataTableOrdering ?? [];
                await runtime.analyzeTable(tableId, table, { clientContext, columnAggregates: false, ordering });
                if (!current) {
                    release(tableId);
                    return;
                }
                const previous = shown.current;
                shown.current = tableId;
                setState({ status: 'ready', tableId, table });
                if (previous != null) release(previous);
            } catch (error) {
                if (tableId != null) release(tableId);
                runtime.logger.warn('Loading a table failed', { error: stringifyError(error) }, LOG_CTX);
                if (current) setState(state => state.status === 'ready' ? state : { status: 'failed', error: stringifyError(error) });
            }
        })();
        return () => { current = false; };
    }, [runtime, release, load, clientContext]);
    return state;
}

// The runs

/// The options of a run of a workbook
export interface WorkbookExecutionOptions {
    /// Run the scripts that a change of these inputs affects. A run that holds the workbook stops, the run starts
    /// once the workbook is free, with the inputs of every change since.
    inputs?: readonly string[];
    /// Run these scripts with what they need, by their indexes in feed order. Every script without, a run of the
    /// workbook targets all of them and runs on past the scripts that fail to plan.
    targets?: readonly number[];
}

/// Is the compute database of the runtime ready? The runs and the computations wait for it.
export function useComputeReady(): boolean {
    const runtime = React.useContext(RUNTIME_CTX);
    const database = runtime?.computeDatabase ?? null;
    const subscribe = React.useMemo(() => database == null ? NO_SUBSCRIPTION : (listener: () => void) => database.subscribe(listener), [database]);
    const getSnapshot = React.useCallback(() => database?.ready ?? false, [database]);
    return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/// The compute database of the runtime once it is ready, null before and without a runtime, e.g. for the Parquet
/// export of a result or the files of a shell
export function useComputeDatabase(): EmbeddedComputeDatabase | null {
    const runtime = React.useContext(RUNTIME_CTX);
    const ready = useComputeReady();
    const [database, setDatabase] = React.useState<EmbeddedComputeDatabase | null>(null);
    React.useEffect(() => {
        if (runtime == null || !ready) return;
        let current = true;
        runtime.computeDatabase.get().then(resolved => { if (current) setDatabase(resolved); }, () => { });
        return () => { current = false; };
    }, [runtime, ready]);
    return ready ? database : null;
}

/// The run of a workbook from its `run` slice. `busy` while the whole workbook runs, `runActive` while any run holds
/// the workbook, a run of the workbook or of one of its scripts: the workbook starts no other run then. A run reads the
/// stored results and the results of the queries with the compute database, a run is `ready` once the compute database
/// of the runtime is (`useComputeReady`). Without a workbook nothing runs.
export function useWorkbookExecution(workbookId: string | null) {
    const runtime = React.useContext(RUNTIME_CTX);
    const run = useView('run', workbookId);
    const ready = useComputeReady();
    const state = run?.state ?? null;
    const held = run?.held != null;
    return React.useMemo(() => {
        const busy = state?.busy ?? false;
        return {
            state,
            busy,
            ready,
            runActive: busy || held,
            start: (options?: WorkbookExecutionOptions) => {
                if (runtime == null || workbookId == null) return;
                // A failed statement and a failed plan show on their scripts, a run that fails otherwise shows as an error
                const failed = (error: unknown) => runtime.logger.error('The run of the workbook failed', { workbookId, error: stringifyError(error) }, 'workbook_execution');
                runtime.runWorkbook(workbookId, {
                    inputs: options?.inputs == null ? undefined : [...options.inputs],
                    targets: options?.targets == null ? undefined : [...options.targets],
                }).then(result => {
                    const failure = result.outcome.failure;
                    if (failure != null && failure.kind === 'error' && failure.queryId == null) failed(result.error);
                }, failed);
            },
            stop: () => { if (workbookId != null) runtime?.stopRun(workbookId); },
        };
    }, [state, held, runtime, workbookId, ready]);
}

/// Run a script of a workbook with the scripts it references, a refresh reads no cached results. Resolves once the run
/// ended, a failure shows on the script.
export type ScriptRun = (workbookId: string, scriptKey: number, options?: { refresh?: boolean }) => Promise<void>;

/// The runs of single scripts of the runtime, null without a runtime
export function useScriptRun(): ScriptRun | null {
    const runtime = React.useContext(RUNTIME_CTX);
    return React.useMemo(() => runtime == null ? null : async (workbookId, scriptKey, options = {}) => {
        try {
            await runtime.runScript(workbookId, scriptKey, { refresh: options.refresh });
        } catch (error) {
            runtime.logger.warn('Workbook script run failed', { workbookId, scriptKey: scriptKey.toString(), error: stringifyError(error) }, 'workbook_execution');
        }
    }, [runtime]);
}
