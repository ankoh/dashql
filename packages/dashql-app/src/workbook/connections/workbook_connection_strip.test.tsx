import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkbookConnectionRows } from './workbook_connection_strip.js';
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import { FakeRuntime, fakeRuntime } from '@akohn/dashql-react/testing/fake_runtime';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

function trino(connectionId: string, health: ConnectionHealth): ConnectionState {
    return {
        connectionId,
        connectionHealth: health,
        connectorType: ConnectorType.TRINO,
        workbooks: [],
        label: { name: 'Trino', connector: 'Trino', detail: 'Http', text: 'Trino Http' },
        params: { trino: { endpoint: `https://${connectionId}.example` } },
        details: { setupParams: { endpoint: `https://${connectionId}.example` }, channel: null, connector: { kind: 'trino' } },
    } as unknown as ConnectionState;
}

describe('WorkbookConnectionRows', () => {
    let container: HTMLDivElement;
    let root: Root;
    /// The overlay reads the connection of its settings from the runtime
    const connections = new Map(['lake', 'warehouse'].map(id => [id, trino(id, ConnectionHealth.NOT_STARTED)]));
    const runtime = fakeRuntime({ connectionUsage: () => null as never, connectionsOfAuthentication: () => [] }, (kind, id) => kind === 'connection' ? connections.get(id as string) ?? null : null);
    const settings = () => document.querySelector<HTMLElement>('[data-expanded]');
    const endpoint = () => [...settings()!.querySelectorAll('input')].map(input => input.value).find(value => value.startsWith('https://'));
    const rows = () => [...container.querySelectorAll<HTMLElement>('[data-testid="workbook-connection"]')];
    const mainButton = (row: HTMLElement) => row.querySelector<HTMLButtonElement>('button')!;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });
    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('is hidden without connections', () => {
        act(() => root.render(<FakeRuntime runtime={runtime}><WorkbookConnectionRows connections={[]} attention={false} /></FakeRuntime>));
        expect(container.querySelector('[data-testid="workbook-connections"]')).toBeNull();
    });

    it('shows the health of every connection', () => {
        const connections = [
            trino('lake', ConnectionHealth.ONLINE),
            trino('warehouse', ConnectionHealth.NOT_STARTED),
            trino('mart', ConnectionHealth.FAILED),
            trino('cube', ConnectionHealth.CONNECTING),
        ];
        act(() => root.render(<FakeRuntime runtime={runtime}><WorkbookConnectionRows connections={connections} attention={false} /></FakeRuntime>));
        expect(rows().map(row => row.dataset.health)).toEqual(['ONLINE', 'NOT_STARTED', 'FAILED', 'CONNECTING']);
        // The name in the card, the health as a dot at its right, in words in its label
        expect(rows().map(row => row.textContent)).toEqual(['Trino Http', 'Trino Http', 'Trino Http', 'Trino Http']);
        expect(rows().map(row => mainButton(row).getAttribute('aria-label'))).toEqual([
            'Trino Http: Connected', 'Trino Http: Disconnected', 'Trino Http: Failed', 'Trino Http: Connecting',
        ]);
        expect(rows().map(row => row.querySelector('[data-testid="workbook-connection-health"]') != null)).toEqual([true, true, true, true]);
    });

    it('opens the settings of a connection only when asked', () => {
        const connections = [trino('lake', ConnectionHealth.ONLINE), trino('warehouse', ConnectionHealth.NOT_STARTED)];
        act(() => root.render(<FakeRuntime runtime={runtime}><WorkbookConnectionRows connections={connections} attention={false} /></FakeRuntime>));
        // Nothing connects by itself
        expect(settings()).toBeNull();
        act(() => mainButton(rows()[0]).click());
        expect(endpoint()).toBe('https://lake.example');
        // The overlay is anchored to the row: a press on the row keeps it open, a press on another one closes it
        const press = (row: HTMLElement) => act(() => { row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); });
        press(rows()[0]);
        expect(settings()).not.toBeNull();
        press(rows()[1]);
        expect(settings()).toBeNull();
        act(() => mainButton(rows()[1]).click());
        expect(endpoint()).toBe('https://warehouse.example');
    });

    it('opens the overview of a connection when the page offers it', () => {
        const connections = [trino('lake', ConnectionHealth.ONLINE)];
        const overview = () => container.querySelector<HTMLButtonElement>('[data-testid="workbook-connection-overview"]');
        act(() => root.render(<FakeRuntime runtime={runtime}><WorkbookConnectionRows connections={connections} attention={false} /></FakeRuntime>));
        expect(overview()).toBeNull();
        const onOpenOverview = vi.fn();
        act(() => root.render(<FakeRuntime runtime={runtime}><WorkbookConnectionRows connections={connections} attention={false} onOpenOverview={onOpenOverview} /></FakeRuntime>));
        expect(overview()!.getAttribute('aria-label')).toBe('Open the overview of Trino Http');
        act(() => overview()!.click());
        expect(onOpenOverview).toHaveBeenCalledWith('lake');
        expect(settings()).toBeNull();
    });

    it('draws attention to the connections that are not connected', () => {
        const connections = [trino('lake', ConnectionHealth.ONLINE), trino('warehouse', ConnectionHealth.FAILED)];
        act(() => root.render(<FakeRuntime runtime={runtime}><WorkbookConnectionRows connections={connections} attention /></FakeRuntime>));
        expect(rows().map(row => row.hasAttribute('data-attention'))).toEqual([false, true]);
    });
});
