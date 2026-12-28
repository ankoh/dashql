import * as React from 'react';

import type { Runtime } from '@akohn/dashql/runtime';
import { ConnectionHealth } from '@akohn/dashql/platform/connections/connection_state';

import { useRuntime } from '../hooks.js';

/// A result that a script shows although it no longer fits the script: the result of its stored file, computed for other
/// values of its inputs or for an earlier text, or computed over such a result upstream (`resultOutdated` of the script,
/// the core compares the keys, `outdatedBy` of the stored result names the scripts whose results don't fit them)
export interface OutdatedResult {
    /// The name of the connection of the script whose result is why, the script itself or the first one upstream, as
    /// the list of the connections numbers it, e.g. `Hyper #2`
    readonly connectionName: string;
    /// Is that connection not online? Then it is why no run replaced the result, a run waits for the connection.
    readonly offline: boolean;
    /// The file name of the script upstream whose result is why, e.g. `orders.sql`, null if it is the script itself
    readonly upstream: string | null;
    /// The inputs that the scripts whose results are why read, with their values now, the literals of their `@param`
    /// tags: the result doesn't show them
    readonly inputs: readonly OutdatedResultInput[];
}

/// An input that a script reads, with its value now
export interface OutdatedResultInput {
    readonly name: string;
    /// The SQL literal of the value, null without one
    readonly literal: string | null;
}

/// The outdated result of a script, null while its result fits. The core tells whether a script shows one and which
/// scripts are why, the names, the health and the values come from the views of these.
function outdatedResultOf({ store }: Runtime, workbookId: string, scriptKey: number): OutdatedResult | null {
    const script = store.get('script', scriptKey);
    if (script?.resultOutdated !== true) return null;
    const causes = script.storedResult?.outdatedBy ?? [];
    // The first script that is why names the reason
    const cause = store.get('script', causes[0]) ?? script;
    const connection = store.get('connection', cause.connectionId);
    const listed = store.get('connectionList', 'root')?.connections.find(entry => entry.connectionId === cause.connectionId);
    const inputs = store.get('workbookDerived', workbookId)?.inputs ?? [];
    return {
        connectionName: listed?.label.name ?? connection?.label.name ?? 'The connection',
        offline: connection?.connectionHealth !== ConnectionHealth.ONLINE,
        upstream: cause === script ? null : cause.fileName,
        inputs: inputs
            .filter(input => input.consumers.some(consumer => causes.includes(consumer.scriptKey)))
            .map(input => ({ name: input.name, literal: input.literal })),
    };
}

/// Read outdated results of the views of the store. The component renders again when they changed, not with the
/// keystrokes in the scripts or the queries of the connections.
function useOutdated<T>(read: (runtime: Runtime) => T): T {
    const runtime = useRuntime();
    const held = React.useRef<{ text: string; value: T } | null>(null);
    const subscribe = React.useCallback((listener: () => void) => {
        const kinds = ['workbook', 'script', 'workbookDerived', 'connection', 'connectionList'] as const;
        const unsubscribes = kinds.map(kind => runtime.store.subscribeKind(kind, listener));
        return () => unsubscribes.forEach(unsubscribe => unsubscribe());
    }, [runtime]);
    const getSnapshot = () => {
        const value = read(runtime);
        const text = JSON.stringify(value);
        if (held.current?.text !== text) held.current = { text, value };
        return held.current.value;
    };
    return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/// The outdated result of a script, null while it shows none or waits for a run that replaces it. The script model
/// holds it, a view that shows the result of a script without the model reads it here.
export function useOutdatedResult(workbookId: string, scriptKey: number | null | undefined, waiting: boolean): OutdatedResult | null {
    return useOutdated(runtime => scriptKey == null || waiting ? null : outdatedResultOf(runtime, workbookId, scriptKey));
}

/// The outdated results of the scripts of a workbook
export function useOutdatedResults(workbookId: string): readonly OutdatedResult[] {
    return useOutdated(runtime => (runtime.store.get('workbook', workbookId)?.scriptKeys ?? [])
        .map(key => outdatedResultOf(runtime, workbookId, key))
        .filter(result => result != null));
}
