import * as React from 'react';

import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import type { QueryExecutionState } from '@akohn/dashql/platform/query/query_execution_state';
import type { WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { useRuntime, useWorkbookExecution } from '@akohn/dashql-react/hooks';
import type { AgentConversation } from '../../agent/agent_conversation.js';
import type { ConnectionLabelParts } from '../../connections/connection_label.js';
import { workbookEvents, type ReportWorkbookEvent, type WorkbookEvent } from './workbook_events.js';
import { latestScriptQueries, workbookStatus, type ScriptQuery, type WorkbookActivity, type WorkbookStatus } from './workbook_status.js';

/// The latest queries of the scripts. They keep their identity until a script gets another query or name, or a query
/// another status: neither a keystroke nor the progress of a running query renders the component again.
function useLatestScriptQueries(scriptKeys: readonly number[]): readonly ScriptQuery[] {
    const { store } = useRuntime();
    const subscribe = React.useCallback((listener: () => void) => {
        const unsubscribeScripts = store.subscribeKind('script', listener);
        const unsubscribeQueries = store.subscribeKind('query', listener);
        return () => {
            unsubscribeScripts();
            unsubscribeQueries();
        };
    }, [store]);
    const held = React.useRef<readonly ScriptQuery[]>([]);
    const snapshot = React.useCallback(() => {
        const queries = latestScriptQueries(
            scriptKeys.map(key => store.get('script', key)),
            queryId => store.get('query', queryId) as QueryExecutionState | null,
        );
        const unchanged = queries.length === held.current.length && queries.every((query, i) => {
            const before = held.current[i];
            return query.scriptKey === before.scriptKey && query.name === before.name
                && query.queryId === before.queryId && query.status === before.status;
        });
        if (!unchanged) held.current = queries;
        return held.current;
    }, [store, scriptKeys]);
    return React.useSyncExternalStore(subscribe, snapshot, snapshot);
}

export interface WorkbookStatusArgs {
    workbookScripts: WorkbookScripts;
    /// The connections of the workbook, those of its scripts and the pending one
    connections: ReadonlyMap<string, ConnectionState>;
    label: (connection: ConnectionState) => ConnectionLabelParts;
    /// The conversation with the agent
    agent: AgentConversation | null;
    /// How many files are being attached
    attachingFiles: number;
    /// What happened last in the workbook
    lastEvent: WorkbookEvent | null;
    /// Told what ends while the workbook shows
    onEvent: ReportWorkbookEvent;
}

/// The status of the workbook that shows. The runtime tells only states, so what ended is found between two of them.
export function useWorkbookStatus({ workbookScripts, connections: connectionStates, label, agent, attachingFiles, lastEvent, onEvent }: WorkbookStatusArgs): WorkbookStatus | null {
    const workbookId = workbookScripts.workbookId;
    const run = useWorkbookExecution(workbookId).state;
    const queries = useLatestScriptQueries(workbookScripts.scriptKeys);
    const activity = React.useMemo<WorkbookActivity>(() => ({
        agent,
        run,
        queries,
        connections: [...connectionStates.values()].map(connection => ({
            connectionId: connection.connectionId,
            name: label(connection).name,
            health: connection.connectionHealth,
            refreshingCatalog: connection.catalogUpdates?.running ?? false,
        })),
    }), [agent, run, queries, connectionStates, label]);

    // The first state of a workbook is the baseline, what happened before is not told. A layout effect: the bar tells
    // how something ended in the same paint in which it stops telling that it runs.
    const before = React.useRef<{ workbookId: string; activity: WorkbookActivity } | null>(null);
    React.useLayoutEffect(() => {
        const prev = before.current;
        before.current = { workbookId, activity };
        if (prev?.workbookId !== workbookId) return;
        for (const event of workbookEvents(prev.activity, activity)) onEvent(workbookId, event);
    }, [workbookId, activity, onEvent]);

    return workbookStatus(activity, attachingFiles, lastEvent);
}
