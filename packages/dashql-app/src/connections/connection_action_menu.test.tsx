import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { ConnectorType } from '@akohn/dashql/platform/connections/connector_info';

import { ConnectionActionMenu, type ConnectionActions } from './connection_action_menu.js';
import { testConnectionActions } from './connection_test_actions.js';
import type { Runtime } from '@akohn/dashql/runtime';
import { FakeRuntime, fakeRuntime } from '@akohn/dashql-react/testing/fake_runtime';

vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

function database(connectorType: ConnectorType = ConnectorType.HYPER): ConnectionState {
    const trino = connectorType === ConnectorType.TRINO;
    return {
        connectionId: 'database-1',
        connectionHealth: ConnectionHealth.ONLINE,
        connectorType,
        label: trino ? { name: 'Trino', connector: 'Trino', detail: 'Http', text: 'Trino Http' } : { name: 'Hyper', connector: 'Hyper', detail: 'Wasm', text: 'Hyper Wasm' },
        embedded: !trino,
        details: { setupParams: {}, channel: null },
        params: trino ? { trino: { endpoint: 'https://trino.example' } } : { hyper: {} },
    } as unknown as ConnectionState;
}

describe('ConnectionActionMenu', () => {
    // The share overlay asks for the link of the connection
    const runtime = fakeRuntime({
        core: { connectionParamsLoginHint: () => null } as unknown as Runtime['core'],
        exportConnection: async () => 'https://dashql.app/link',
    });
    let container: HTMLDivElement;
    let root: Root;
    let actions: ConnectionActions;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        actions = testConnectionActions();
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    function renderMenu(onRename = vi.fn(), connection = database(), fallback = false) {
        act(() => root.render(
            <FakeRuntime runtime={runtime}><ConnectionActionMenu
                database={connection}
                label="Hyper / WASM"
                actions={actions}
                onRename={onRename}
                fallback={fallback}
            /></FakeRuntime>,
        ));
        act(() => {
            (container.querySelector('[data-testid="connection-menu"]') as HTMLButtonElement).click();
        });
    }

    function clickAction(action: string): void {
        act(() => {
            document.querySelector<HTMLButtonElement>(`[data-testid="connection-menu-item"][data-action="${action}"]`)!.click();
        });
    }

    it('renames the connection', () => {
        const onRename = vi.fn();
        renderMenu(onRename);
        clickAction('rename');

        expect(onRename).toHaveBeenCalledOnce();
    });

    it('offers no link to the embedded Hyper', () => {
        renderMenu();

        expect(document.querySelector('[data-testid="connection-menu-item"][data-action="share-url"]')).toBeNull();
    });

    it('opens the link of a connection', () => {
        renderMenu(vi.fn(), database(ConnectorType.TRINO));
        clickAction('share-url');

        expect(document.querySelector('[data-testid="connection-share-overlay"]')).not.toBeNull();
    });

    it('deletes another connection to the embedded Hyper', () => {
        renderMenu();
        clickAction('delete');

        expect(actions.delete).toHaveBeenCalledWith('database-1');
    });

    it('offers no delete of the connection that workbooks fall back to', () => {
        renderMenu(vi.fn(), database(), true);

        expect(document.querySelector('[data-testid="connection-menu-item"][data-action="delete"]')).toBeNull();
    });
});
