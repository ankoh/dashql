import * as React from 'react';

import { embeddedConnection } from '../../connections/embedded_connection.js';
import { useRuntime } from '@akohn/dashql-react/hooks';

/// Detach a connection from the workbooks
export type ConnectionDetach = (connectionId: string) => Promise<void>;

/// Detach a connection from every workbook whose next script would merely run on it.
///
/// Workbooks without scripts hold the embedded Hyper again, through another connection if this one is one to it.
/// Workbooks with scripts on the connection keep it, see the action `detachConnection` of a workbook.
export function useDetachConnection(): ConnectionDetach {
    const runtime = useRuntime();
    return React.useCallback(async (connectionId: string) => {
        const connections = runtime.store.all('connection');
        const others = [...connections.values()].filter(other => other.connectionId !== connectionId);
        const embedded = embeddedConnection(others, (connection, id) => runtime.createConnection(connection, id));
        for (const workbookId of runtime.store.get('connection', connectionId)?.workbooks ?? []) {
            runtime.dispatch({ workbook: workbookId }, { kind: 'detachConnection', value: { from: connectionId, into: embedded.connectionId } });
        }
    }, [runtime]);
}
