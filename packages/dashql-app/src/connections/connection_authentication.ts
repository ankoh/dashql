import * as React from 'react';

import { useConnectionList, useConnections, useOptionalRuntime } from '@akohn/dashql-react/hooks';
import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { useConnectionLabeler } from '../workbook/connections/connection_labels.js';

/// The labels of the other connections of the authentication of a connection: the same server as the same user, they
/// connect and disconnect with it and share its login (docs/wip/connection_authentication.md). The runtime decides,
/// asked again when the list of the connections or the params of the connection change.
export function useConnectionsOfAuthentication(connection: ConnectionState | null): string[] {
    const runtime = useOptionalRuntime();
    const list = useConnectionList();
    const connections = useConnections();
    const labelOf = useConnectionLabeler();
    const connectionId = connection?.connectionId ?? null;
    const params = connection?.params;
    return React.useMemo(() => {
        if (runtime == null || connectionId == null) return [];
        return runtime.connectionsOfAuthentication(connectionId).flatMap(id => {
            const other = connections.get(id);
            return other == null ? [] : [labelOf(other).text];
        });
        // The params and the list change what the runtime answers
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [runtime, connectionId, params, list, connections, labelOf]);
}
