import * as React from 'react';

import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { useLogger } from '../host/logger_provider.js';
import { useConnectionLabeler } from '../workbook/connections/connection_labels.js';
import { useDetachConnection } from '../workbook/connections/workbook_connection_detach.js';

const LOG_CTX = 'connection_deletion';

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

/// Ask the user whether to delete a connection and delete it, returns whether the user agreed.
///
/// Does nothing for a connection that the runtime doesn't let the user delete. The workbooks whose new scripts default
/// to the connection are detached from it first.
export function useConfirmedConnectionDeletion(): (connectionId: string) => boolean {
    const runtime = useRuntime();
    const logger = useLogger();
    const labelOf = useConnectionLabeler();
    const detachConnection = useDetachConnection();
    const deleteConnection = useDeleteConnection();
    return React.useCallback((connectionId: string) => {
        const connection = runtime.connection(connectionId);
        if (connection == null || !runtime.connectionUsage(connectionId).deletable) return false;
        if (!window.confirm(`Delete the connection "${labelOf(connection).text}"?`)) return false;
        detachConnection(connectionId)
            .then(() => deleteConnection(connectionId))
            .then(() => {
                if (runtime.connection(connectionId) != null) logger.warn('the deleted connection is still in use', { connectionId }, LOG_CTX);
            })
            .catch(error => {
                logger.warn('failed to delete the connection', { connectionId, error: String(error) }, LOG_CTX);
            });
        return true;
    }, [runtime, logger, labelOf, detachConnection, deleteConnection]);
}
