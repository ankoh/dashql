import { describe, expect, it } from 'vitest';

import { ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import { type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import type * as core from '@akohn/dashql';
import { connectionLabelOf, connectionLabels, listedConnections } from './connection_label.js';

// The labels themselves come from the runtime (`labels_of_connections` of the tests of the core runtime)
describe('connections of the same connector', () => {
    const label = (name: string, detail: string) => ({ name, connector: name, detail, text: `${name} ${detail}` });
    const hyper = (connectionId: string, extra: Partial<ConnectionState> = {}) => ({
        connectionId,
        active: true,
        label: label('Hyper', 'Http'),
        connectorType: ConnectorType.HYPER,
        details: { setupParams: { protocol: 'V3_HTTP' }, channel: null },
        ...extra,
    }) as unknown as ConnectionState;
    const trino = (connectionId: string) => ({
        connectionId,
        active: true,
        label: label('Trino', 'Http'),
        connectorType: ConnectorType.TRINO,
        details: { setupParams: {}, channel: null },
    }) as unknown as ConnectionState;
    /// The connections and their list as the runtime shows them, with the listed connections and their ordinals
    const viewsOf = (databases: ConnectionState[], listed: Record<string, boolean> = {}, ordinals: Record<string, number> = {}) => ({
        connections: new Map(databases.map(database => [database.connectionId, database])),
        list: {
            connections: databases.map(database => ({
                connectionId: database.connectionId,
                connectorType: database.connectorType,
                active: database.active,
                listed: listed[database.connectionId] ?? database.active,
                ordinal: ordinals[database.connectionId] ?? null,
                label: ordinals[database.connectionId] == null
                    ? database.label
                    : label(`${database.label.name} #${ordinals[database.connectionId]}`, database.label.detail),
            })),
            connectionsByType: [],
        } as unknown as core.ConnectionListView,
    });

    it('labels connections with the labels of the list', () => {
        const { connections, list } = viewsOf([hyper('a'), trino('t'), hyper('b')], {}, { a: 1, b: 2 });
        const labels = connectionLabels(list);
        expect(connectionLabelOf(connections.get('b')!, labels).text).toBe('Hyper #2 Http');
        expect(connectionLabelOf(connections.get('t')!, labels).text).toBe('Trino Http');
        // A connection outside of the list keeps its own label
        expect(connectionLabelOf(hyper('gone'), labels).text).toBe('Hyper Http');
    });

    it('lists the connections that the list marks as listed', () => {
        // Inactive connections that no workbook uses are not listed
        const { connections, list } = viewsOf([hyper('a', { active: false }), hyper('b', { active: false })], { a: true });
        expect(listedConnections(connections, list, []).map(database => database.connectionId)).toEqual(['a']);
    });

    it('lists the connections in the order of the list, those of the workbook first', () => {
        const { connections, list } = viewsOf([hyper('a'), hyper('b'), trino('t')]);
        const registered = new Map([...connections].reverse());
        expect(listedConnections(registered, list, []).map(database => database.connectionId)).toEqual(['a', 'b', 't']);
        expect(listedConnections(registered, list, [connections.get('t')!]).map(database => database.connectionId)).toEqual(['t', 'a', 'b']);
    });
});
