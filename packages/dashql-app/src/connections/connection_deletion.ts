import * as React from 'react';

import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { useRuntime } from '@akohn/dashql-react/hooks';

/// Delete a connection
export type DeleteConnection = (connectionId: string) => Promise<void>;

/// Delete a connection with its folder.
///
/// The connection is shut down first: its running queries are cancelled, which also stops the workbook executions
/// that wait for them. The registry refuses to delete a connection that workbooks still use.
export function useDeleteConnection(): DeleteConnection {
    const runtime = useRuntime();
    return React.useCallback(async (connectionId: string) => {
        const connection = runtime.store.get('connection', connectionId) as ConnectionState | null;
        if (connection == null) return;
        await Promise.all(connection.queriesActiveOrdered.map(queryId => runtime.cancel(queryId)));
        runtime.dispatch({ connection: connectionId }, { kind: 'deleteConnection' });
    }, [runtime]);
}
