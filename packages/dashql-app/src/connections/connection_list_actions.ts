import * as React from 'react';

import { useConnectionList, useConnections, useRuntime, useWorkbooks } from '@akohn/dashql-react/hooks';
import { useLogger } from '../host/logger_provider.js';
import { useConnectionLabeler } from '../workbook/connections/connection_labels.js';
import { useReplaceConnections } from '../workbook/connections/workbook_connection_replace.js';
import { useConfirmedConnectionDeletion } from './connection_deletion.js';
import type { ConnectionListActions, ConnectionUsage } from './connection_list.js';
import { connectionMergeCandidates } from './connection_merge.js';
import { connectionReplaceBlocker, connectionReplaceCandidates } from './connection_replace.js';

const LOG_CTX = 'connections';

/// The commands on the connections of the list, the page opens the settings
export function useConnectionListActions(openSettings: ConnectionListActions['openSettings']): ConnectionListActions {
    const runtime = useRuntime();
    const connections = useConnections();
    const connectionList = useConnectionList();
    const workbooks = useWorkbooks();
    const logger = useLogger();
    const labelOf = useConnectionLabeler();
    const replaceConnections = useReplaceConnections();
    const deleteConnection = useConfirmedConnectionDeletion();
    const storageWriter = runtime.storage;

    // The runtime decides which workbooks keep a connection. The views of the connections and of the workbooks don't
    // enter the callback, a change of them changes what the runtime answers: the list asks again.
    const describeUsage = React.useCallback((connectionId: string): ConnectionUsage => {
        const usage = runtime.connectionUsage(connectionId);
        return { workbookCount: usage.workbookCount, blockingWorkbookCount: usage.blockingWorkbookCount, fallback: usage.fallback };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [runtime, connections, workbooks]);

    return React.useMemo<ConnectionListActions>(() => ({
        describeUsage,
        openSettings,
        // A blank name restores the default label
        rename: (connectionId, name) => runtime.dispatch({ connection: connectionId }, { kind: 'rename', value: { name } }),
        refreshCatalog: connectionId => runtime.refreshCatalog(connectionId, true),
        delete: deleteConnection,
        mergeCandidateCount: connectionId => connectionMergeCandidates(runtime.core, connections, connectionList, connectionId).length,
        // Merge the duplicates of a connection into it, their workbooks move to the connection
        merge: connectionId => {
            const database = connections.get(connectionId);
            const duplicates = connectionMergeCandidates(runtime.core, connections, connectionList, connectionId);
            if (database == null || duplicates.length === 0) return;
            const what = duplicates.length === 1 ? 'its duplicate' : `its ${duplicates.length} duplicates`;
            if (!window.confirm(`Merge ${what} into the connection "${labelOf(database).text}"?`)) return;
            replaceConnections(duplicates.map(duplicate => duplicate.connectionId), connectionId).catch(error => {
                logger.warn('failed to merge connections', { connectionId, error: String(error) }, LOG_CTX);
            });
        },
        // The picker offers every other listed connection
        replaceBlocker: connectionId => connectionReplaceBlocker(connections, connectionList, connectionId, workbookId => storageWriter.isWorkbookHeld(workbookId)),
        replaceCandidates: connectionId => connectionReplaceCandidates(connections, connectionList, connectionId),
        // Replace a connection with another one in every workbook, the connection is removed afterwards
        replace: (connectionId, targetId) => {
            replaceConnections([connectionId], targetId)
                .then(removed => {
                    if (!removed.includes(connectionId)) logger.warn('the replaced connection is still in use', { connectionId, target: targetId }, LOG_CTX);
                })
                .catch(error => {
                    logger.warn('failed to replace the connection', { connectionId, target: targetId, error: String(error) }, LOG_CTX);
                });
        },
    }), [connectionList, connections, deleteConnection, describeUsage, labelOf, logger, openSettings, replaceConnections, runtime, storageWriter]);
}
