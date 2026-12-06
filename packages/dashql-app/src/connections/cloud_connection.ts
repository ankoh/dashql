import * as React from 'react';

import { createAttachedConnectionParamsForConnector, newConnectionFromParams, type ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';
import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { CONNECTOR_INFOS, ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import { useConnections, useOptionalRuntime } from '@akohn/dashql-react/hooks';

import { useStableArray } from '../utils/use_stable_array.js';

// A cloud is a connection that keeps the workbooks that the user publishes to it in the tables of DashQL. It is no
// connection of the workbooks: the runtime keeps it in the clouds of the app manifest, no script runs on it and the
// lists of connections leave it out (`cloud` of the connection view). The app may have several clouds, all equal. See
// docs/design/cloud.md.

/// The name of a new local cloud
const LOCAL_CLOUD_NAME = 'Local Cloud';

/// The kinds of a new cloud: a Hyper server, Database.com, or the local cloud on the embedded Hyper
export type NewCloudKind = ConnectorType.HYPER | ConnectorType.DBCOM | 'local';

/// The clouds among the connections, in the order they were added
export function findCloudConnections(connections: ReadonlyMap<string, ConnectionState>): ConnectionState[] {
    return [...connections.values()].filter(connection => connection.cloud);
}

/// The clouds in the order they were added
export function useCloudConnections(): ConnectionState[] {
    const connections = useConnections();
    const clouds = React.useMemo(() => findCloudConnections(connections), [connections]);
    // The list keeps its identity while the clouds are unchanged, consumers depend on it in effects
    return useStableArray(clouds);
}

/// Add a cloud, returns its connection. A cloud on a server starts with the params of a new connection, its settings
/// follow; the local cloud needs none.
export function useCreateCloud(): (kind: NewCloudKind) => ConnectionState {
    const runtime = useOptionalRuntime();
    const addCloud = useAddCloud();
    return React.useCallback((kind: NewCloudKind) => {
        if (runtime == null) throw new Error('the clouds need a RuntimeProvider');
        const params = kind === 'local'
            ? runtime.core.localCloudParams<ConnectionParams>()
            : createAttachedConnectionParamsForConnector(runtime.core, CONNECTOR_INFOS[kind]);
        return addCloud(params, kind === 'local' ? LOCAL_CLOUD_NAME : null);
    }, [addCloud, runtime]);
}

/// Add a cloud with params, e.g. those of a cloud link, returns its connection
export function useAddCloud(): (params: ConnectionParams, name: string | null) => ConnectionState {
    const runtime = useOptionalRuntime();
    return React.useCallback((params: ConnectionParams, name: string | null) => {
        if (runtime == null) throw new Error('the clouds need a RuntimeProvider');
        return runtime.createConnection(newConnectionFromParams(params, { active: true, cloud: true, ...(name == null ? {} : { name }) }));
    }, [runtime]);
}
