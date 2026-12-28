import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as core from '@akohn/dashql';

import { ConnectionHealth } from '@akohn/dashql/platform/connections/connection_state';
import type { ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';

import { WorkbookTestBackend } from '@akohn/dashql/platform/testing/workbook_test_backend';
import { workbookPath } from '../../app/router.js';
import { addTestConnection } from '../../tests/test_connections.js';
import { SidebarTestApp } from './workbook_sidebar_test_app.js';

vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;
beforeAll(async () => { await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED }); });

/// The workbook that the page shows
const CURRENT_WORKBOOK = '00000000-0000-4000-8000-000000000101';
/// Another workbook
const OTHER_WORKBOOK = '00000000-0000-4000-8000-000000000102';
/// The embedded Hyper, the connection of the current workbook
const LOCAL = 'local-database';
const EMBEDDED = { hyper: { protocol: 'WASM', endpoint: '' } } as ConnectionParams;
const hyperServer = (endpoint: string) => ({ hyper: { protocol: 'V3_HTTP', endpoint } }) as ConnectionParams;
const trino = (endpoint: string) => ({ trino: { endpoint } }) as ConnectionParams;

describe('WorkbookWorkbenchSidebar workbook creation', () => {
    let app: SidebarTestApp;
    const container = () => app.root.container;

    function render(props: Parameters<SidebarTestApp['render']>[1] = {}): void {
        app.render(CURRENT_WORKBOOK, props);
    }

    /// Add a connection to the runtime
    async function addConnection(connectionId: string, params: ConnectionParams, options: { active?: boolean; health?: ConnectionHealth } = {}): Promise<void> {
        await act(async () => { await addTestConnection(app.runtime, { connectionId, params, ...options }); });
    }

    /// Create a workbook on a connection, with a script on each of the other connections
    function addWorkbook(workbookId: string, name: string, connectionId: string, scriptConnectionIds: string[] = []): void {
        act(() => {
            app.runtime.createWorkbook(connectionId, name, false, undefined, workbookId);
            scriptConnectionIds.forEach((scriptConnectionId, i) => {
                app.runtime.dispatch({ workbook: workbookId }, { kind: 'createScript', value: { text: 'select 1', base: `${i + 1}`, connectionId: scriptConnectionId } });
            });
            app.runtime.flush();
        });
    }

    /// The workbooks of the runtime
    const workbooks = () => app.runtime.store.all('workbook');

    beforeEach(async () => {
        app = new SidebarTestApp(new WorkbookTestBackend());
        // The sidebar takes the height of the container, the panel of the connections has its own below it
        container().style.height = '800px';
        app.render(null);
        await addConnection(LOCAL, EMBEDDED);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        app.unmount();
    });

    function byTestId(testId: string): HTMLElement | null {
        return document.querySelector(`[data-testid="${testId}"]`);
    }

    function click(testId: string): void {
        act(() => {
            (byTestId(testId) as HTMLButtonElement).click();
        });
    }

    /// The connector of the open connection settings
    function settingsConnector(): string | null | undefined {
        return byTestId('connector-name')?.textContent;
    }

    it('lists the workbooks', async () => {
        await addConnection('attached-database', hyperServer('http://attached'));
        addWorkbook(CURRENT_WORKBOOK, 'Current workbook', LOCAL, ['attached-database']);
        render();

        expect(container().querySelector('ul[aria-label="Workbooks"]')?.textContent).toContain('Current workbook');
    });

    it('opens the greeter instead of creating a workbook', async () => {
        addWorkbook(CURRENT_WORKBOOK, 'Current workbook', LOCAL);
        render();
        const connectionCount = app.runtime.store.all('connection').size;
        click('create-workbook');
        // The greeter shows the ephemeral workbook at the root
        const ephemeral = [...workbooks().values()].filter(workbook => workbook.ephemeral);
        expect(ephemeral).toHaveLength(1);
        await waitForRender(() => expect((app.location.state as { workbookId?: string } | null)?.workbookId).toBe(ephemeral[0].workbookId));
        expect(app.location.pathname).toBe('/');
        expect([...workbooks().values()].filter(workbook => !workbook.ephemeral)).toHaveLength(1);
        expect(app.runtime.store.all('connection').size).toBe(connectionCount);
        expect(settingsConnector()).toBeUndefined();
    });

    it.each([ConnectionHealth.NOT_STARTED, ConnectionHealth.CONNECTING, ConnectionHealth.FAILED])('selects a disconnected workbook immediately (%s)', async connectionHealth => {
        await addConnection('trino-database', trino('http://trino'), { health: connectionHealth });
        addWorkbook(CURRENT_WORKBOOK, 'Current workbook', LOCAL);
        addWorkbook(OTHER_WORKBOOK, 'Trino workbook', 'trino-database');
        render();

        act(() => {
            Array.from(container().querySelectorAll('button'))
                .find(button => button.textContent?.includes('Trino workbook'))!
                .click();
        });

        expect(settingsConnector()).toBeUndefined();
        await waitForRender(() => expect(app.location.pathname).toBe(workbookPath(OTHER_WORKBOOK)));
    });

    it('stays on the list when the workbook to go back to is deleted', async () => {
        addWorkbook(CURRENT_WORKBOOK, 'Current workbook', LOCAL);
        addWorkbook(OTHER_WORKBOOK, 'Other workbook', LOCAL);
        app.navigate('/workbooks');
        await app.settle();
        render({ listShown: true });
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        click('workbook-row-menu');
        await act(async () => (document.querySelector('[data-testid="workbook-menu-item"][data-action="delete"]') as HTMLButtonElement).click());
        await waitForRender(() => expect((app.location.state as { workbookId?: string } | null)?.workbookId).toBe(OTHER_WORKBOOK));
        expect(app.location.pathname).toBe('/workbooks');
    });

    it('opens the selected workbook from the page of the list, its caret shows the scripts', async () => {
        addWorkbook(CURRENT_WORKBOOK, 'Current workbook', LOCAL, [LOCAL]);
        app.navigate('/workbooks');
        await app.settle();
        render({ listShown: true });
        const name = () => container().querySelector<HTMLButtonElement>('[aria-label="Workbooks"] button[aria-current]')!;
        act(() => name().querySelector('[data-caret]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        expect(name().getAttribute('aria-expanded')).toBe('true');
        await app.settle();
        expect(app.location.pathname).toBe('/workbooks');
        act(() => name().click());
        await waitForRender(() => expect(app.location.pathname).toBe(workbookPath(CURRENT_WORKBOOK)));
    });

    it('leaves URL sharing to the published workbook', () => {
        addWorkbook(CURRENT_WORKBOOK, 'Current workbook', LOCAL);
        render();

        click('workbook-row-menu');
        expect(document.querySelector('[data-testid="workbook-menu-item"][data-action="rename"]')).not.toBeNull();
        expect(document.querySelector('[data-testid="workbook-menu-item"][data-action="share-url"]')).toBeNull();
    });

    it('renames a workbook in place from the workbook row menu', async () => {
        addWorkbook(CURRENT_WORKBOOK, 'Untitled', LOCAL);
        render();

        click('workbook-row-menu');
        act(() => (document.querySelector('[data-testid="workbook-menu-item"][data-action="rename"]') as HTMLButtonElement).click());
        const input = container().querySelector('input[aria-label="Workbook name"]') as HTMLInputElement;
        expect(input).not.toBeNull();
        expect(document.activeElement).toBe(input);
        expect(input.value).toBe('Untitled');

        // Escape abandons the edit
        act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        expect(container().querySelector('input[aria-label="Workbook name"]')).toBeNull();
        expect(workbooks().get(CURRENT_WORKBOOK)!.name).toBe('Untitled');

        click('workbook-row-menu');
        act(() => (document.querySelector('[data-testid="workbook-menu-item"][data-action="rename"]') as HTMLButtonElement).click());
        const second = container().querySelector('input[aria-label="Workbook name"]') as HTMLInputElement;
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(second, 'Revenue');
            second.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        });
        await waitForRender(() => expect(workbooks().get(CURRENT_WORKBOOK)!.name).toBe('Revenue'));
        expect(container().querySelector('input[aria-label="Workbook name"]')).toBeNull();
    });

    it('does not rename a workbook when double-clicking its name', () => {
        addWorkbook(CURRENT_WORKBOOK, 'Untitled', LOCAL);
        render();

        const name = container().querySelector('[aria-label="Workbooks"] button[aria-current]') as HTMLButtonElement;
        act(() => name.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
        // Renaming is in the row menu, like the rename of a folder
        expect(container().querySelector('input[aria-label="Workbook name"]')).toBeNull();
    });

    it('opens export settings before saving from the workbook row menu', () => {
        addWorkbook(CURRENT_WORKBOOK, 'Current workbook', LOCAL);
        render();

        click('workbook-row-menu');
        const exportItem = document.querySelector('[data-testid="workbook-menu-item"][data-action="export"]') as HTMLButtonElement;
        expect(exportItem).not.toBeNull();

        act(() => exportItem.click());
        expect(document.querySelector('button[aria-label="Save File"]')).not.toBeNull();
    });
});
