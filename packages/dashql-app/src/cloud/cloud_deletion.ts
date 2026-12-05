import { useDeleteConnection } from '../connections/connection_deletion.js';
import { useLogger } from '../host/logger_provider.js';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';

// Removing a cloud. A cloud is no connection of the workbooks, so removing it deletes its connection and nothing else
// changes. The tables of a cloud on a server stay with the published workbooks, a local cloud takes its database with
// it. See docs/design/cloud.md.

/// How the menus of a cloud remove it
export interface CloudRemoval {
    /// Is it a local cloud, whose published workbooks go with it?
    deletes: boolean;
    /// The text of the action
    text: string;
    /// Remove the cloud after a confirmation. A failure is logged and shown.
    run: () => void;
}

/// Remove a cloud from the menus of the cloud: its connection is deleted, a local cloud with its database
export function useCloudRemoval(connectionId: string, localCloud: boolean, onRemoved?: () => void): CloudRemoval {
    const deleteConnection = useDeleteConnection();
    const logger = useLogger();
    const question = localCloud
        ? 'Delete the local cloud? It deletes the workbooks published to it in this browser.'
        : 'Remove the cloud? The workbooks published to it stay on the server.';
    return {
        deletes: localCloud,
        text: localCloud ? 'Delete local cloud' : 'Remove cloud',
        run: () => {
            if (!window.confirm(question)) return;
            deleteConnection(connectionId).then(() => onRemoved?.(), error => {
                logger.error('Removing the cloud failed', { connectionId, error: stringifyError(error) }, 'cloud_deletion');
                window.alert(error instanceof Error ? error.message : String(error));
            });
        },
    };
}
