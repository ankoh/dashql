import * as React from 'react';

import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { embeddedConnection, newWorkbookConnection } from './embedded_connection.js';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { getHyperLinkTabState } from './hyper/hyper_link.js';

/// Resolve the connection that new workbooks start on, see `newWorkbookConnection`
export function useNewWorkbookConnection(): () => ConnectionState {
    const runtime = useRuntime();
    return React.useCallback(() => {
        const connections = runtime.store.all('connection') as ReadonlyMap<string, ConnectionState>;
        return newWorkbookConnection(connections, (connection, id) => runtime.createConnection(connection, id), getHyperLinkTabState().current);
    }, [runtime]);
}

/// Resolve the connection to the embedded Hyper, see `embeddedConnection`
export function useEmbeddedConnection(): () => ConnectionState {
    const runtime = useRuntime();
    return React.useCallback(() => {
        const connections = runtime.store.all('connection') as ReadonlyMap<string, ConnectionState>;
        return embeddedConnection(connections.values(), (connection, id) => runtime.createConnection(connection, id));
    }, [runtime]);
}
