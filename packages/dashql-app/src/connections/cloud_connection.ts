import * as React from 'react';

import { createAttachedConnectionParamsForConnector, newConnectionFromParams, type ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';
import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { CONNECTOR_INFOS, ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import { useConnections, useOptionalRuntime } from '@akohn/dashql-react/hooks';
import { useAppConfig } from '../config/app_config.js';

// A cloud is a connection that keeps the workbooks that the user publishes to it in the tables of DashQL. It is no
// connection of the workbooks: the runtime keeps it in the clouds of the app manifest, no script runs on it and the
// lists of connections leave it out (`cloud` of the connection view). The app may have several clouds, all equal. See
// docs/design/cloud.md.

/// The name of a new local cloud
export const LOCAL_CLOUD_NAME = 'Local Cloud';

/// The kinds of a new cloud: a Hyper server, Database.com, or the local cloud on the embedded Hyper
export type NewCloudKind = ConnectorType.HYPER | ConnectorType.DBCOM | 'local';

/// The clouds among the connections, in the order they were added
export function findCloudConnections(connections: ReadonlyMap<string, ConnectionState>): ConnectionState[] {
    return [...connections.values()].filter(connection => connection.cloud);
}

const NO_CLOUDS: ConnectionState[] = [];

/// Are the clouds enabled in the app settings? Off when unset.
export function useCloudEnabled(): boolean {
    return useAppConfig()?.settings?.cloudEnabled ?? false;
}

/// The clouds in the order they were added, none while the clouds are disabled
export function useCloudConnections(): ConnectionState[] {
    const enabled = useCloudEnabled();
    const connections = useConnections();
    const clouds = React.useMemo(() => findCloudConnections(connections), [connections]);
    // The list keeps its identity while the clouds are unchanged, consumers depend on it in effects
    const latest = React.useRef(clouds);
    const same = latest.current.length === clouds.length && latest.current.every((cloud, i) => cloud === clouds[i]);
    if (!same) latest.current = clouds;
    return enabled && latest.current.length > 0 ? latest.current : NO_CLOUDS;
}

/// Add a cloud, returns its connection. A cloud on a server starts with the params of a new connection, its settings
/// follow; the local cloud needs none.
export function useCreateCloud(): (kind: NewCloudKind) => ConnectionState {
    const runtime = useOptionalRuntime();
    return React.useCallback((kind: NewCloudKind) => {
        if (runtime == null) throw new Error('the clouds need a RuntimeProvider');
        const params = kind === 'local'
            ? runtime.core.localCloudParams<ConnectionParams>()
            : createAttachedConnectionParamsForConnector(runtime.core, CONNECTOR_INFOS[kind]);
        const name = kind === 'local' ? { name: LOCAL_CLOUD_NAME } : {};
        return runtime.createConnection(newConnectionFromParams(params, { active: true, cloud: true, ...name }));
    }, [runtime]);
}
