import * as React from 'react';
import * as arrow from 'apache-arrow';
import { MemoryRouter, useLocation, type Location } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as core from '@akohn/dashql';

import type { Runtime } from '@akohn/dashql/runtime';
import type { ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';
import { ConnectionHealth } from '@akohn/dashql/platform/connections/connection_state';
import { CONNECTOR_INFOS, ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import { TestAppStorage } from '@akohn/dashql/platform/testing/test_app_storage';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { LoggerProvider } from '../../host/logger_provider.js';
import { StorageProvider } from '../../storage/storage_provider.js';
import { addTestConnection } from '../../tests/test_connections.js';
import { TestRuntime } from '../../tests/test_runtime.js';
import { connectionsPath, relationSearch, type RouteContext } from '../../app/router.js';
import { CONNECTION_HEALTH_NAMES } from '../connection_status.js';
import { ConnectionsPage } from './connections_page.js';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;
beforeAll(async () => { await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED }); });

const WORKBOOK = '00000000-0000-4000-8000-000000000101';
const LOCAL = 'local';
const EMBEDDED = { hyper: { protocol: 'WASM', endpoint: '' } } as ConnectionParams;
const trino = (endpoint: string) => ({ trino: { endpoint, auth: { basic: { username: 'ada', secret: '' } } } }) as unknown as ConnectionParams;
const ORDERS = { database: 'hive', schema: 'sales', table: 'orders' };

describe('ConnectionsPage', () => {
    let root: ReturnType<typeof createTestRoot>;
    let runtime: Runtime;
    let location: Location;
    const execute = vi.fn<(connectionId: string, args: { query: string }) => [number, Promise<arrow.Table | null>]>();
    const cancel = vi.fn(async () => {});

    function Capture() {
        runtime = useRuntime();
        location = useLocation();
        return null;
    }

    /// Show the page at a path, or only the providers
    function render(shown: boolean, path = '/connections'): void {
        const state: RouteContext = { workbookId: WORKBOOK, openingWorkbook: false };
        const [pathname, search = ''] = path.split('?');
        root.render(
            <LoggerProvider>
                <MemoryRouter initialEntries={[{ pathname, search: search && `?${search}`, state }]}>
                    <StorageProvider storage={new TestAppStorage()}>
                        <TestRuntime execute={execute as never} cancel={cancel}>
                            <Capture />
                            {shown && <div style={{ width: 1200, height: 800 }}><ConnectionsPage workbookId={WORKBOOK} /></div>}
                        </TestRuntime>
                    </StorageProvider>
                </MemoryRouter>
            </LoggerProvider>,
        );
    }

    async function add(connectionId: string, params: ConnectionParams, options: { active?: boolean; health?: ConnectionHealth; error?: string } = {}): Promise<void> {
        await act(async () => { await addTestConnection(runtime, { connectionId, params, active: true, ...options }); });
    }

    /// Declare tables in the catalog of a connection
    function declare(connectionId: string, text: string): void {
        act(() => {
            const catalog = core.DashQL.instantiated()!.runtimeTestCatalog(runtime.module, connectionId)!;
            const script = core.DashQL.instantiated()!.createScript(catalog);
            script.replaceText(text);
            script.analyze();
            catalog.loadScript(script, core.buffers.catalog.CatalogLayer.CONNECTION);
            script.destroy();
        });
    }

    const byTestId = (testId: string) => root.container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    const rows = () => [...root.container.querySelectorAll<HTMLButtonElement>('[data-testid="connection-row"]')];
    const row = (connectionId: string) => root.container.querySelector<HTMLButtonElement>(`[data-testid="connection-row"][data-connection-id="${connectionId}"]`)!;
    const settingsConnector = () => document.querySelector('[data-testid="connector-name"]')?.textContent;
    /// Show a connection and open the menu of its bar
    async function menuItem(connectionId: string, action: string): Promise<HTMLButtonElement | null> {
        act(() => row(connectionId).click());
        // The path changes before the page shows the connection
        await waitForRender(() => expect(row(connectionId).getAttribute('aria-current')).toBe('page'));
        act(() => byTestId('connection-menu')!.click());
        return document.querySelector(`[data-testid="connection-menu-item"][data-action="${action}"]`);
    }

    const closeMenu = () => act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

    beforeEach(() => {
        root = createTestRoot();
        execute.mockReset();
        cancel.mockClear();
        render(false);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        root.unmount();
    });

    it('lists the connections and shows the one that the user picks', async () => {
        await add(LOCAL, EMBEDDED, { health: ConnectionHealth.ONLINE });
        await add('lake', trino('http://trino'));
        await add('unlisted', trino('http://unlisted'), { active: false });
        render(true);
        expect(rows()).toHaveLength(2);
        expect(root.container.textContent).toContain('Select a connection');

        act(() => row('lake').click());
        await waitForRender(() => expect(location.pathname).toBe(connectionsPath('lake')));
        expect(row('lake').getAttribute('aria-current')).toBe('page');
        // The route keeps the workbook that the other pages go back to
        expect((location.state as RouteContext).workbookId).toBe(WORKBOOK);
        const details = [...byTestId('connection-details')!.children].map(detail => [...detail.children].map(part => part.textContent));
        expect(details).toContainEqual(['Status', CONNECTION_HEALTH_NAMES[ConnectionHealth.NOT_STARTED]]);
        expect(details).toContainEqual(['Endpoint', 'http://trino']);
        expect(details).toContainEqual(['User', 'ada']);
        expect(details).toContainEqual(['Used by', '0 workbooks']);
        // The embedded Hyper has no user
        act(() => row(LOCAL).click());
        await waitForRender(() => expect(byTestId('connection-details')!.textContent).toContain('In this window'));
        expect(byTestId('connection-details')!.textContent).not.toContain('User');
        act(() => row('lake').click());
        await waitForRender(() => expect(location.pathname).toBe(connectionsPath('lake')));
        expect(byTestId('connection-failure')).toBeNull();
        expect(byTestId('connection-catalog')!.textContent).toContain('Connect to read the catalog');
    });

    it('tells why a connection failed', async () => {
        await add('lake', trino('http://trino'), { health: ConnectionHealth.FAILED, error: 'the server refused the user ada' });
        render(true);
        act(() => row('lake').click());
        // What Trino says, not that the query failed
        await waitForRender(() => expect(byTestId('connection-failure')?.textContent).toBe('the server refused the user ada'));
        expect(byTestId('connection-details')!.textContent).toContain('Health check failed');
    });

    it('creates a connection that no workbook uses and opens its settings', async () => {
        await add(LOCAL, EMBEDDED);
        render(true);
        act(() => root.container.querySelector<HTMLButtonElement>('[aria-label="Create connection"]')!.click());
        act(() => [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Connection connector"] button')]
            .find(item => item.textContent === CONNECTOR_INFOS[ConnectorType.TRINO].names.displayShort)!.click());
        const created = [...runtime.store.all('connection').values()].find(connection => connection.connectorType === ConnectorType.TRINO)!;
        expect(created).toMatchObject({ active: true, workbooks: [] });
        await waitForRender(() => expect(location.pathname).toBe(connectionsPath(created.connectionId)));
        expect(settingsConnector()).toBe(CONNECTOR_INFOS[ConnectorType.TRINO].names.displayLong);
    });

    it('renames a connection in its bar', async () => {
        await add(LOCAL, EMBEDDED);
        render(true);
        const input = () => root.container.querySelector<HTMLInputElement>('input[aria-label="Connection name"]');
        const rename = (await menuItem(LOCAL, 'rename'))!;
        act(() => rename.click());
        expect(document.activeElement).toBe(input());
        act(() => input()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        expect(input()).toBeNull();
        const title = () => root.container.querySelector('main h1')!;
        act(() => title().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
        input()!.value = 'Scratch';
        act(() => input()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
        await waitForRender(() => expect(title().textContent).toBe('Scratch'));
        expect(row(LOCAL).textContent).toContain('Scratch');
    });

    it('leaves a connection that is deleted, and deletes none that scripts use', async () => {
        await add(LOCAL, EMBEDDED);
        await add('lake', trino('http://trino'));
        await add('used', trino('http://used'));
        act(() => {
            runtime.createWorkbook(LOCAL, 'Workbook', false, undefined, WORKBOOK);
            // The next script runs on the lake, a script runs on the other one
            runtime.dispatch({ workbook: WORKBOOK }, { kind: 'createScript', value: { text: 'select 1', base: '1', connectionId: 'used' } });
            runtime.dispatch({ workbook: WORKBOOK }, { kind: 'setPendingConnection', value: { connectionId: 'lake' } });
            runtime.flush();
        });
        render(true);
        // The workbooks fall back to the embedded Hyper
        expect(await menuItem(LOCAL, 'delete')).toBeNull();
        closeMenu();
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
        const used = (await menuItem('used', 'delete'))!;
        act(() => used.click());
        expect(confirm).not.toHaveBeenCalled();
        closeMenu();

        const remove = (await menuItem('lake', 'delete'))!;
        expect(remove.disabled).toBe(false);
        await act(async () => remove.click());
        await waitForRender(() => expect(location.pathname).toBe(connectionsPath()));
        expect(runtime.store.get('connection', 'lake') ?? null).toBeNull();
        expect(runtime.store.get('workbook', WORKBOOK)!.pendingConnectionId).not.toBe('lake');
    });

    describe('with a catalog', () => {
        const tables = () => [...root.container.querySelectorAll<HTMLElement>('[data-testid="catalog-table"]')];
        const relationPath = `${connectionsPath('lake')}${relationSearch(ORDERS)}`;

        /// Show the page at a path with a lake and an embedded Hyper that hold tables. The router of a render keeps its first path.
        async function open(path: string, health = ConnectionHealth.ONLINE): Promise<void> {
            root.unmount();
            root = createTestRoot();
            render(false, path);
            await add(LOCAL, EMBEDDED, { health });
            declare(LOCAL, 'create table hyper.public.events(id bigint);');
            await add('lake', trino('http://trino'), { health });
            declare('lake', `
                create table hive.sales.orders(id bigint not null, "Total" decimal(10,2) null, note varchar); create table hive.sales.customers(name varchar);
                create table hive.web.clicks(url varchar);
            `);
            render(true, path);
        }

        it('shows a table of the catalog with its columns', async () => {
            await open(connectionsPath('lake'));
            await waitForRender(() => expect(root.container.querySelectorAll('[data-testid="catalog-schema"]')).toHaveLength(2));
            // The schemas are collapsed until the user expands one
            expect(tables()).toHaveLength(0);
            expect(root.container.textContent).toContain('Select a table to see its columns');
            act(() => root.container.querySelector<HTMLButtonElement>('[data-testid="catalog-schema"]')!.click());
            expect(tables().map(table => table.textContent)).toEqual(['customers1 col', 'orders3 cols']);
            act(() => tables()[1].click());
            await waitForRender(() => expect(location.search).toBe(relationSearch(ORDERS)));
            expect(byTestId('connection-relation')!.getAttribute('aria-label')).toBe('hive.sales.orders');
            expect(root.container.textContent).not.toContain('Select a table to see its columns');
            expect([...root.container.querySelectorAll('[data-testid="connection-relation-column"]')].map(column => column.textContent))
                .toEqual(['idbigintfalse', 'Totalnumeric(10,2)true', 'notevarchar']);
            const headers = () => [...root.container.querySelectorAll('[data-testid="connection-relation"] th')].map(header => header.textContent);
            expect(headers()).toEqual(['Column', 'Type', 'Nullable']);
            // Nothing tells which columns of the customers can be null
            act(() => tables()[0].click());
            await waitForRender(() => expect(headers()).toEqual(['Column', 'Type']));
        });

        it('filters the tables', async () => {
            await open(connectionsPath('lake'));
            act(() => byTestId('catalog-filter-button')!.click());
            const input = byTestId('catalog-filter-input') as HTMLInputElement;
            expect(document.activeElement).toBe(input);
            expect(input.placeholder).toBe('Filter 3 tables');
            act(() => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'CLICK');
                input.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await waitForRender(() => expect(tables().map(table => table.textContent)).toEqual(['clicks1 col']));
            // Closing the filter clears it, the schemas are collapsed again
            act(() => byTestId('catalog-filter-close')!.click());
            expect(byTestId('catalog-filter-input')).toBeNull();
            await waitForRender(() => expect(tables()).toHaveLength(0));
        });

        it('hides the selected table with another click on its row', async () => {
            await open(relationPath);
            const selected = () => tables().find(table => table.getAttribute('aria-current') === 'true');
            await waitForRender(() => expect(selected()?.textContent).toBe('orders3 cols'));
            act(() => selected()!.click());
            await waitForRender(() => expect(byTestId('connection-relation')).toBeNull());
            expect(location.pathname + location.search).toBe(connectionsPath('lake'));
            // The schema stays expanded
            expect(tables().map(table => table.textContent)).toEqual(['customers1 col', 'orders3 cols']);
        });

        it('names a table that the catalog does not hold', async () => {
            await open(`${connectionsPath('lake')}${relationSearch({ ...ORDERS, table: 'gone' })}`);
            expect(root.container.textContent).toContain('The catalog has no table gone');
        });

        it('samples the rows of a table once the user asks for them', async () => {
            await open(relationPath);
            // The table that the URL names shows in the tree
            await waitForRender(() => expect(tables().find(table => table.getAttribute('aria-current') === 'true')?.textContent).toBe('orders3 cols'));
            expect(execute).not.toHaveBeenCalled();
            execute.mockReturnValue([42, new Promise(() => {})]);
            const size = () => byTestId('relation-sample-rows') as HTMLButtonElement;
            const slider = () => document.querySelector<HTMLInputElement>('[data-testid="relation-sample-slider"]')!;
            expect(size().textContent).toBe('10k of the first 1M rows');
            expect(slider()).toBeNull();
            act(() => size().click());
            // The slider steps through the sizes, moving it runs nothing
            const move = (input: HTMLInputElement, step: string) => act(() => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, step);
                input.dispatchEvent(new Event('input', { bubbles: true }));
            });
            move(slider(), slider().max);
            move(document.querySelector<HTMLInputElement>('[data-testid="relation-sample-first-rows"]')!, '2');
            await waitForRender(() => expect(size().textContent).toBe('100k of the first 10M rows'));
            // Trino has one strategy
            expect(document.querySelector('[data-testid="relation-sample-strategy"]')).toBeNull();
            expect(execute).not.toHaveBeenCalled();
            closeMenu();
            act(() => byTestId('relation-sample-compute')!.click());
            expect(execute).toHaveBeenCalledOnce();
            expect(execute.mock.calls[0][0]).toBe('lake');
            expect(execute.mock.calls[0][1]).toMatchObject({
                query: expect.stringContaining('from "hive"."sales"."orders" limit 10000000'),
                analyzeResults: true,
            });
            // The sample can be cancelled while it runs, but not computed again
            expect(byTestId('relation-sample-compute')).toBeNull();
            expect(byTestId('relation-sample-cancel')).not.toBeNull();
            expect(size().disabled).toBe(true);
            // Another table stops the query and samples no rows by itself
            act(() => tables().find(table => table.textContent!.startsWith('customers'))!.click());
            await waitForRender(() => expect(byTestId('connection-relation')!.getAttribute('aria-label')).toBe('hive.sales.customers'));
            expect(cancel).toHaveBeenCalledWith(42);
            expect(byTestId('relation-sample-compute')).not.toBeNull();
            expect(execute).toHaveBeenCalledOnce();
        });

        it('samples a base table of a Hyper with TABLESAMPLE once the user picks it', async () => {
            await open(`${connectionsPath(LOCAL)}${relationSearch({ database: 'hyper', schema: 'public', table: 'events' })}`);
            await waitForRender(() => expect(byTestId('relation-sample-rows')).not.toBeNull());
            const strategy = (name: string) => document.querySelector<HTMLButtonElement>(`[data-testid="relation-sample-strategy"][data-strategy="${name}"]`)!;
            expect(strategy('firstRows').getAttribute('aria-current')).toBe('true');
            act(() => strategy('tableSample').click());
            expect(strategy('tableSample').getAttribute('aria-current')).toBe('true');
            // It covers the whole table, there are no first rows to pick
            expect(byTestId('relation-sample-rows')!.textContent).toBe('10k rows');
            act(() => byTestId('relation-sample-rows')!.click());
            expect(document.querySelector('[data-testid="relation-sample-slider"]')).not.toBeNull();
            expect(document.querySelector('[data-testid="relation-sample-first-rows"]')).toBeNull();
            closeMenu();
            execute.mockReturnValue([43, new Promise(() => {})]);
            act(() => byTestId('relation-sample-compute')!.click());
            expect(execute.mock.calls[0][1].query).toBe('select "id" from "public"."events" tablesample system (10000 rows)');
        });

        it('samples no rows without a connected connection', async () => {
            await open(relationPath, ConnectionHealth.NOT_STARTED);
            expect((byTestId('relation-sample-compute') as HTMLButtonElement).disabled).toBe(true);
            expect(byTestId('relation-sample')!.textContent).toContain('Connect to sample the rows');
        });
    });
});
