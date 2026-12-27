import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkbookConnectionRows, type WorkbookConnectionRowsDependencies } from './workbook_connection_strip.js';
import { WorkbookReadOnlyContext } from '../workbook_read_only.js';
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import { FakeRuntime } from '@akohn/dashql-react/testing/fake_runtime';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

function trino(connectionId: string, health: ConnectionHealth): ConnectionState {
    return {
        connectionId,
        connectionHealth: health,
        connectorType: ConnectorType.TRINO,
        label: { name: 'Trino', connector: 'Trino', detail: 'Http', text: 'Trino Http' },
        params: { trino: { endpoint: 'https://trino.example' } },
        details: { setupParams: { endpoint: 'https://trino.example' }, channel: null, connector: { kind: 'trino' } },
    } as unknown as ConnectionState;
}

function embeddedHyper(connectionId: string): ConnectionState {
    return {
        connectionId,
        connectionHealth: ConnectionHealth.ONLINE,
        connectorType: ConnectorType.HYPER,
        embedded: true,
        label: { name: 'Hyper', connector: 'Hyper', detail: 'Wasm', text: 'Hyper Wasm' },
    } as unknown as ConnectionState;
}

describe('WorkbookConnectionRows', () => {
    let container: HTMLDivElement;
    let root: Root;
    type OverlayProps = React.ComponentProps<WorkbookConnectionRowsDependencies['ConnectionSettingsOverlay']>;
    let settingsProps: OverlayProps | null;
    const dependencies: WorkbookConnectionRowsDependencies = {
        ConnectionSettingsOverlay: (props: OverlayProps) => {
            settingsProps = props;
            React.useEffect(() => () => { settingsProps = null; }, []);
            return null;
        },
    };
    const rows = () => [...container.querySelectorAll<HTMLElement>('[data-testid="workbook-connection"]')];
    const mainButton = (row: HTMLElement) => row.querySelector<HTMLButtonElement>('button')!;

    beforeEach(() => {
        settingsProps = null;
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });
    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('is hidden without connections', () => {
        act(() => root.render(<FakeRuntime><WorkbookConnectionRows connections={[]} attention={false} dependencies={dependencies} /></FakeRuntime>));
        expect(container.querySelector('[data-testid="workbook-connections"]')).toBeNull();
    });

    it('shows the health of every connection', () => {
        const connections = [
            trino('lake', ConnectionHealth.ONLINE),
            trino('warehouse', ConnectionHealth.NOT_STARTED),
            trino('mart', ConnectionHealth.FAILED),
            trino('cube', ConnectionHealth.CONNECTING),
        ];
        act(() => root.render(<FakeRuntime><WorkbookConnectionRows connections={connections} attention={false} dependencies={dependencies} /></FakeRuntime>));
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
        act(() => root.render(<FakeRuntime><WorkbookConnectionRows connections={connections} attention={false} dependencies={dependencies} /></FakeRuntime>));
        // Nothing connects by itself
        expect(settingsProps).toBeNull();
        act(() => mainButton(rows()[0]).click());
        expect(settingsProps!.connectionId).toBe('lake');
        // The overlay is anchored to the row
        expect(settingsProps!.anchorRef.current).toBe(rows()[0]);
        act(() => settingsProps!.onClose());
        expect(settingsProps).toBeNull();
        act(() => mainButton(rows()[1]).click());
        expect(settingsProps!.connectionId).toBe('warehouse');
    });

    it('opens the overview of a connection when the page offers it', () => {
        const connections = [trino('lake', ConnectionHealth.ONLINE)];
        const overview = () => container.querySelector<HTMLButtonElement>('[data-testid="workbook-connection-overview"]');
        act(() => root.render(<FakeRuntime><WorkbookConnectionRows connections={connections} attention={false} dependencies={dependencies} /></FakeRuntime>));
        expect(overview()).toBeNull();
        const onOpenOverview = vi.fn();
        act(() => root.render(<FakeRuntime><WorkbookConnectionRows connections={connections} attention={false} onOpenOverview={onOpenOverview} dependencies={dependencies} /></FakeRuntime>));
        expect(overview()!.getAttribute('aria-label')).toBe('Open the overview of Trino Http');
        act(() => overview()!.click());
        expect(onOpenOverview).toHaveBeenCalledWith('lake');
        expect(settingsProps).toBeNull();
    });

    it('locks every connection of a read-only workbook, also the embedded Hyper, they open nothing', () => {
        const connections = [trino('warehouse', ConnectionHealth.NOT_STARTED), embeddedHyper('hyper')];
        const onOpenOverview = vi.fn();
        act(() => root.render(
            <FakeRuntime><WorkbookReadOnlyContext.Provider value>
                <WorkbookConnectionRows connections={connections} attention onOpenOverview={onOpenOverview} dependencies={dependencies} />
            </WorkbookReadOnlyContext.Provider></FakeRuntime>,
        ));
        expect(rows().map(row => mainButton(row).getAttribute('aria-label'))).toEqual([
            'Trino Http: Locked until the workbook is imported', 'Hyper Wasm: Locked until the workbook is imported',
        ]);
        for (const row of rows()) {
            expect(row.hasAttribute('data-locked')).toBe(true);
            expect(row.hasAttribute('data-attention')).toBe(false);
            expect(row.querySelector('[data-testid="workbook-connection-overview"]')).toBeNull();
            act(() => mainButton(row).click());
            expect(settingsProps).toBeNull();
        }
    });

    it('draws attention to the connections that are not connected', () => {
        const connections = [trino('lake', ConnectionHealth.ONLINE), trino('warehouse', ConnectionHealth.FAILED)];
        act(() => root.render(<FakeRuntime><WorkbookConnectionRows connections={connections} attention dependencies={dependencies} /></FakeRuntime>));
        expect(rows().map(row => row.hasAttribute('data-attention'))).toEqual([false, true]);
    });
});
