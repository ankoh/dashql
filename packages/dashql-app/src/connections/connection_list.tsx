import * as React from 'react';
import symbols from '@akohn/dashql-svg-symbols';

import { classNames } from '@akohn/dashql-react/dom/classnames';
import { ConnectionHealth, connectorInfoOf, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { CONNECTION_HEALTH_NAMES, ConnectionHealthDot } from './connection_status.js';
import type { ConnectionLabelParts } from './connection_label.js';
import * as styles from './connection_list.module.css';
import { CONNECTOR_ICON_STYLE, useConnectorIcon } from './connector_icon.js';

/// The facts of a connection in one line, e.g. `https://trino · ada · 412 tables`
export function connectionFacts(connection: Pick<ConnectionState, 'embedded' | 'location' | 'user'>, tableCount: number): string[] {
    return [
        connection.embedded ? 'In this window' : connection.location,
        connection.user,
        tableCount > 0 ? `${tableCount.toLocaleString()} ${tableCount === 1 ? 'table' : 'tables'}` : null,
    ].filter(fact => fact != null);
}

interface ConnectionListProps {
    connections: readonly ConnectionState[];
    labelOf: (database: ConnectionState) => ConnectionLabelParts;
    /// The tables of the catalog of a connection
    tableCountOf: (connectionId: string) => number;
    /// The connection that shows next to the list
    selectedId: string | null;
    onSelect: (connectionId: string) => void;
}

/// The connections of the app, one row each: a click shows the connection, its bar has the commands. A compact window
/// shows the facts of a connection below its name.
export function ConnectionList(props: ConnectionListProps): React.ReactElement {
    return (
        <ul className={styles.list} aria-label="Connections">
            {props.connections.map(connection => (
                <ConnectionRow
                    key={connection.connectionId}
                    {...props}
                    connection={connection}
                />
            ))}
        </ul>
    );
}

interface ConnectionRowProps extends Omit<ConnectionListProps, 'connections'> {
    connection: ConnectionState;
}

function ConnectionRow(props: ConnectionRowProps): React.ReactElement {
    const { connection } = props;
    const { connectionId, connectionHealth } = connection;
    const connectorIcon = useConnectorIcon();
    const labelParts = props.labelOf(connection);
    const selected = props.selectedId === connectionId;
    const health = CONNECTION_HEALTH_NAMES[connectionHealth];
    const facts = connectionFacts(connection, props.tableCountOf(connectionId));
    if (connectionHealth !== ConnectionHealth.ONLINE) facts.unshift(health);
    return (
        <li>
            <button
                type="button"
                className={classNames(styles.row, selected && styles.row_selected)}
                data-connection-id={connectionId}
                data-testid="connection-row"
                aria-current={selected ? 'page' : undefined}
                aria-label={`${labelParts.text}: ${health}`}
                onClick={() => props.onSelect(connectionId)}
            >
                <svg className={styles.logo} width="14" height="14" aria-hidden="true">
                    <use xlinkHref={`${symbols}#${connectorIcon(connectorInfoOf(connection))}`} style={CONNECTOR_ICON_STYLE} />
                </svg>
                <span className={styles.texts}>
                    <span className={styles.name}>{labelParts.name}</span>
                    <span className={styles.facts}>{facts.join(' · ')}</span>
                </span>
                <ConnectionHealthDot health={connectionHealth} />
            </button>
        </li>
    );
}
