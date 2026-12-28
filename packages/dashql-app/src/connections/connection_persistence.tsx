import * as React from 'react';

import type { ConnectionSaveOutcome } from '@akohn/dashql';
import type { ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';
import { useConnection, useRuntime } from '@akohn/dashql-react/hooks';

// Saving a connection is a command of the runtime (docs/design/dashql_runtime.md), the view of the connection shows the
// save while it runs. These hooks bind it for the settings.

/// The state of saving a connection
export interface ConnectionSaveState {
    /// Is the connection being saved?
    saving: boolean;
    /// The outcome of the last save, if any
    result: ConnectionSaveOutcome | null;
}

/// Did saving persist the connection everywhere?
export function connectionSaveSucceeded(result: ConnectionSaveOutcome): boolean {
    return result.error == null && result.failedWorkbooks.length === 0;
}

/// Save a connection and observe the save state
export function useConnectionSave(connectionId: string | null) {
    const runtime = useRuntime();
    const view = useConnection(connectionId)?.save ?? null;
    const state: ConnectionSaveState = { saving: view?.saving ?? false, result: view?.outcome ?? null };
    const save = React.useCallback(async (): Promise<ConnectionSaveOutcome | null> => {
        if (connectionId == null) return null;
        return await runtime.saveConnection(connectionId);
    }, [connectionId, runtime]);
    const retry = React.useCallback(async (workbookIds: string[]): Promise<ConnectionSaveOutcome | null> => {
        if (connectionId == null) return null;
        return await runtime.retrySave(connectionId, workbookIds);
    }, [connectionId, runtime]);
    return { ...state, save, retry };
}

/// Save the params of any connection, e.g. of a connection that is not shown
export function useConnectionSaver(): (connectionId: string, params: ConnectionParams) => Promise<ConnectionSaveOutcome> {
    const runtime = useRuntime();
    return React.useCallback(async (connectionId: string, params: ConnectionParams) => {
        return await runtime.saveConnection(connectionId, params);
    }, [runtime]);
}

/// Save the draft of a connection before connecting with it.
/// Resolves false if the connection must not be set up because the draft could not be saved.
export function useSaveBeforeConnect(connectionId: string | null): () => Promise<boolean> {
    const runtime = useRuntime();
    return React.useCallback(async () => {
        if (connectionId == null) return true;
        const connection = runtime.store.get('connection', connectionId);
        if (connection?.paramsDraft == null) return true;
        const result = await runtime.saveConnection(connectionId);
        return result.error == null;
    }, [connectionId, runtime]);
}
