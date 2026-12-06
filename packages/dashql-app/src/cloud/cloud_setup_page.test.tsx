import * as React from 'react';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { CloudSetupPage, cloudSetupStep } from './cloud_setup_page.js';
import { CloudStateProvider, useClouds, type CloudsApi } from './cloud_state.js';
import type { CloudWorkbooks } from './cloud_workbooks.js';
import { CLOUD_DATABASE, CLOUD_MIGRATIONS, installCloudStore } from './cloud_store_schema.js';
import { createCloudFolder, deleteCloudFolder } from './cloud_folders.js';
import { cloudLinkParameter } from './cloud_link_parameter.js';
import { useCloudSetupGate, type CloudLinkLocation, type CloudSetupGateDependencies } from '../app/loading/cloud_setup_gate.js';
import { AppConfigProvider, useAppConfig, type AppConfig } from '../config/app_config.js';
import { FlavorProvider } from '../config/flavor_provider.js';
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import type { ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';
import type { QueryExecutor } from '@akohn/dashql/platform/connections/query_execution_args';
import { TestRuntime } from '../tests/test_runtime.js';
import { LoggerProvider } from '../host/logger_provider.js';
import type { HyperDB, HyperDBConnection } from '@akohn/dashql/platform/hyperdb/hyperdb_wasm';
import { StorageProvider } from '../storage/storage_provider.js';
import { WorkbookTestBackend } from '@akohn/dashql/platform/testing/workbook_test_backend';
import { createTestHyperDB, testDatabasePath } from '../tests/hyperdb_test_client.js';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import * as core from '@akohn/dashql';
import type { Runtime } from '@akohn/dashql/runtime';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { addTestConnection, setTestConnectionHealth, type TestConnectionSpec } from '../tests/test_connections.js';

// The page of the cloud setup on the embedded Hyper of the tests: a Hyper server and a local cloud, each with a session
// that the query executor runs their statements on, with a database attached as "dashql".

let appRuntime: Runtime | null = null;

/// A start of the app without a link
const NO_LINK: CloudLinkLocation = { path: '/', parameter: null };

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;
let dashql: core.DashQL;
let database: HyperDB;
let dispose: () => Promise<void>;
/// The session of the Hyper server
let connection: HyperDBConnection;
/// The session of the local cloud, it attaches only the database of the local cloud
let localCloud: HyperDBConnection;

beforeAll(async () => {
    dashql = await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED });
    const test = await createTestHyperDB('dashql-cloud-setup');
    database = test.database;
    dispose = test.dispose;
    connection = await database.connect();
    const path = await testDatabasePath(`dashql-cloud-setup-${crypto.randomUUID()}.hyper`);
    await connection.execute(`CREATE DATABASE "${path}"`);
    await connection.execute(`ATTACH DATABASE "${path}" AS "${CLOUD_DATABASE}"`);
    const localPath = await testDatabasePath(`dashql-cloud-setup-local-${crypto.randomUUID()}.hyper`);
    localCloud = await database.connect({ defaultDatabase: null, attachedDatabases: [{ path: localPath, alias: CLOUD_DATABASE }] });
}, 60_000);
afterAll(async () => {
    await connection?.close();
    await localCloud?.close();
    await dispose?.();
});

/// A Hyper cloud of the runtime, a server unless a local cloud
function hyperCloud(connectionId: string, health: ConnectionHealth, local = false, error?: string): TestConnectionSpec {
    return {
        connectionId,
        name: local ? 'Trial' : 'Server',
        params: local ? dashql.localCloudParams<ConnectionParams>() : { hyper: { protocol: 'V3_HTTP', endpoint: 'http://localhost:7484' } } as ConnectionParams,
        active: true,
        cloud: true,
        health,
        error,
    };
}

describe('cloud setup page', () => {
    let root: ReturnType<typeof createTestRoot>;
    let config: AppConfig | null;
    let clouds: CloudsApi | null;
    let logins: string[];

    /// The count that the last render of the tree showed, and the update of it
    let renderedCount = 0;
    let setCount: (count: number) => void = () => {};

    function Capture() {
        appRuntime = useRuntime();
        config = useAppConfig();
        clouds = useClouds();
        const [count, setCountState] = React.useState(0);
        renderedCount = count;
        setCount = setCountState;
        return null;
    }

    /// Wait until the updates that are pending now have rendered. An update outside of act and events gets the default
    /// lane, it renders with the earlier updates of the default lane or after them, e.g. those of the effects of a render.
    async function renderPending() {
        const next = renderedCount + 1;
        setCount(next);
        await waitForRender(() => expect(renderedCount).toBe(next));
    }

    // A connection of the embedded Hyper runs one statement at a time, the app opens a session per statement
    let statements: Promise<unknown> = Promise.resolve();
    const execute: QueryExecutor = (connectionId, args) => {
        const session = connectionId === 'trial' ? localCloud : connection;
        const result = statements.then(() => session.query(args.query, args.abortSignal));
        statements = result.catch(() => {});
        return [0, result];
    };

    /// Logging in brings the connection online, the page renders it later. The gate opens no workbook without a link.
    const dependencies: CloudSetupGateDependencies = {
        useOpenCloudWorkbook: () => async () => null,
        useCloudLogin: (connectionId: string | null) => ({
            available: true,
            cancel: () => {},
            login: async () => {
                logins.push(connectionId!);
                await setTestConnectionHealth(appRuntime!, connectionId!, ConnectionHealth.ONLINE);
            },
        }),
        CompactNavBar: () => null,
    };

    beforeEach(async () => {
        await statements;
        await connection.execute(`DROP SCHEMA IF EXISTS "${CLOUD_DATABASE}"."dashql" CASCADE`);
        root = createTestRoot();
        config = null;
        clouds = null;
        logins = [];
    });
    afterEach(async () => {
        root.unmount();
        await statements;
    });

    const tree = (content: React.ReactElement | null) => (
        <LoggerProvider>
            <FlavorProvider requested={null}>
                <AppConfigProvider>
                    <MemoryRouter>
                        <StorageProvider backend={new WorkbookTestBackend()}>
                            <TestRuntime execute={execute}>
                                <CloudStateProvider>
                                    <Capture />
                                    {content}
                                </CloudStateProvider>
                            </TestRuntime>
                        </StorageProvider>
                    </MemoryRouter>
                </AppConfigProvider>
            </FlavorProvider>
        </LoggerProvider>
    );

    /// Render the providers and add the clouds
    async function prepare(connections: TestConnectionSpec[]) {
        await root.render(tree(null));
        await vi.waitFor(() => expect(config).not.toBeNull());
        await act(async () => {
            for (const spec of connections) await addTestConnection(appRuntime!, spec);
        });
    }

    /// The page with the cloud it sets up, choosing a cloud sets up that one
    function Page(props: { initial: string | null; startup: boolean; onDone: () => void }) {
        const [target, setTarget] = React.useState(props.initial);
        return <CloudSetupPage startup={props.startup} connectionId={target} onChoose={setTarget} onDone={props.onDone} dependencies={dependencies} />;
    }

    const page = () => root.container.querySelector<HTMLElement>('[data-testid="cloud-setup-page"]');
    const button = (testId: string) => root.container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
    const installerState = () => root.container.querySelector<HTMLElement>('[data-testid="cloud-installer"]')?.dataset.state;

    it('derives its step from the cloud connection', () => {
        // The step reads only the health of the cloud
        const cloud = (connectionHealth: ConnectionHealth) => ({ connectionHealth }) as ConnectionState;
        expect(cloudSetupStep(null, false)).toBe('choose');
        expect(cloudSetupStep(cloud(ConnectionHealth.NOT_STARTED), false)).toBe('login');
        expect(cloudSetupStep(cloud(ConnectionHealth.FAILED), true)).toBe('configure');
        expect(cloudSetupStep(cloud(ConnectionHealth.ONLINE), true)).toBe('install');
    });

    it('chooses the cloud, logs in, installs DashQL and counts the workbooks', async () => {
        await prepare([hyperCloud('server', ConnectionHealth.NOT_STARTED)]);
        const onDone = vi.fn();
        await root.render(tree(<Page initial={null} startup={false} onDone={onDone} />));
        expect(page()!.dataset.step).toBe('choose');
        expect(root.container.textContent).toContain('Server Http');

        await act(async () => button('cloud-set-up-connection')!.click());
        await vi.waitFor(() => expect(page()!.dataset.step).toBe('login'));
        expect(button('cloud-setup-login')!.textContent).toContain('Server Http');
        expect(button('cloud-setup-done')!.textContent).toBe('Close');

        await act(async () => button('cloud-log-in')!.click());
        expect(logins).toEqual(['server']);
        await vi.waitFor(() => expect(installerState()).toBe('missing'));
        await act(async () => button('cloud-installer-run')!.click());
        await vi.waitFor(() => expect(installerState()).toBe('current'));
        await vi.waitFor(() => expect(root.container.querySelector('[data-testid="cloud-setup-workbooks"]')?.textContent).toBe('0 workbooks'));
        expect(clouds!.clouds[0].installation?.state).toBe('current');
        expect(clouds!.clouds[0].stats).toEqual({ workbooks: 0, folders: 0, versions: 0, lastPublishedAt: null });

        expect(button('cloud-setup-done')!.textContent).toBe('Continue');
        await act(async () => button('cloud-setup-done')!.click());
        expect(onDone).toHaveBeenCalledOnce();
    });

    it('goes on by itself at the start of the app when the cloud needs nothing', async () => {
        await installCloudStore(async (sql, signal) => await connection.query(sql, signal));
        await createCloudFolder(async (sql, signal) => await connection.query(sql, signal), 'Reports', null);
        await prepare([hyperCloud('server', ConnectionHealth.ONLINE)]);
        const onDone = vi.fn();
        await root.render(tree(<Page initial="server" startup onDone={onDone} />));
        await vi.waitFor(() => expect(onDone).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(clouds!.clouds[0].stats?.folders).toBe(1));
    });

    it('skips the cloud at the start of the app', async () => {
        await prepare([hyperCloud('server', ConnectionHealth.FAILED, false, 'connection refused')]);
        const onDone = vi.fn();
        await root.render(tree(<Page initial="server" startup onDone={onDone} />));
        expect(page()!.dataset.step).toBe('login');
        expect(root.container.querySelector('[role="alert"]')!.textContent).toBe('connection refused');
        expect(button('cloud-setup-done')!.textContent).toBe('Continue Without Cloud');
        await act(async () => button('cloud-setup-done')!.click());
        expect(onDone).toHaveBeenCalledOnce();
        expect(logins).toEqual([]);
        expect(clouds!.clouds.map(cloud => cloud.connectionId)).toEqual(['server']);
    });

    it('cleans up a cloud with current tables on request', async () => {
        const query = async (sql: string, signal?: AbortSignal) => await connection.query(sql, signal);
        await installCloudStore(query);
        const kept = await createCloudFolder(query, 'Kept', null);
        const old = await createCloudFolder(query, 'Old', null);
        await deleteCloudFolder(query, kept.folderId);
        await deleteCloudFolder(query, old.folderId);
        // Deleted more than 30 days ago
        await connection.execute(`UPDATE "${CLOUD_DATABASE}"."dashql"."workbook_folders" SET deleted_at = now() - INTERVAL '31 days' WHERE folder_id = '${old.folderId}'`);
        await prepare([hyperCloud('server', ConnectionHealth.ONLINE)]);
        await root.render(tree(<Page initial="server" startup={false} onDone={() => {}} />));
        await vi.waitFor(() => expect(installerState()).toBe('current'));
        const summary = () => root.container.querySelector('[data-testid="cloud-cleanup-summary"]')?.textContent;
        expect(summary()).toBe('Removes what was deleted more than 30 days ago');

        await act(async () => button('cloud-cleanup-run')!.click());
        await vi.waitFor(() => expect(summary()).toBe('Removed 1 folder'));
        // After the statements of the page, the session runs one at a time
        const [, read] = execute('server', { query: `SELECT CAST(folder_id AS text) AS folder_id FROM "${CLOUD_DATABASE}"."dashql"."workbook_folders"` } as never);
        const folders = (await read)!;
        expect([...folders].map(row => String(row.folder_id))).toEqual([kept.folderId]);
        await act(async () => button('cloud-cleanup-run')!.click());
        await vi.waitFor(() => expect(summary()).toBe('Nothing to remove'));
    });

    it('adds a new cloud that no list of connections shows', async () => {
        // A connection of the workbooks that could be a cloud is not offered
        await prepare([{ ...hyperCloud('data', ConnectionHealth.NOT_STARTED), cloud: false }]);
        await root.render(tree(<Page initial={null} startup={false} onDone={() => {}} />));
        expect(page()!.dataset.step).toBe('choose');
        expect(root.container.textContent).not.toContain('Server Http');

        await act(async () => button('cloud-setup-new-local')!.click());
        await vi.waitFor(() => expect(clouds!.clouds).toHaveLength(1));
        const added = appRuntime!.connection(clouds!.clouds[0].connectionId)!;
        expect(added.cloud).toBe(true);
        expect(added.localCloud).toBe(true);
        expect(added.name).toBe('Local Cloud');
        const listed = appRuntime!.store.get('connectionList', 'root')!.connections;
        expect(listed.filter(entry => entry.listed).map(entry => entry.connectionId)).toEqual(['data']);
        expect(listed.find(entry => entry.connectionId === added.connectionId)?.cloud).toBe(true);
        // The page sets up the new cloud, there is one local cloud
        await vi.waitFor(() => expect(page()!.dataset.step).not.toBe('choose'));
        await statements;
    });

    it('logs in to the local cloud without asking and installs DashQL in it', async () => {
        await prepare([hyperCloud('trial', ConnectionHealth.NOT_STARTED, true)]);
        await root.render(tree(<Page initial="trial" startup={false} onDone={() => {}} />));
        await vi.waitFor(() => expect(logins).toEqual(['trial']));
        await vi.waitFor(() => expect(installerState()).toBe('missing'));
        await act(async () => button('cloud-installer-run')!.click());
        await vi.waitFor(() => expect(installerState()).toBe('current'));
        await statements;
        expect(Number((await localCloud.query(`SELECT version FROM "dashql"."dashql"."cloud_store"`)).get(0)!.version)).toBe(CLOUD_MIGRATIONS.length);
        await localCloud.execute(`DROP SCHEMA "dashql"."dashql" CASCADE`);
    });

    it('shows when the app asks for it', async () => {
        function Gate() {
            return useCloudSetupGate(true, NO_LINK, dependencies) ?? <div data-testid="workbench" />;
        }
        await prepare([]);
        await root.render(tree(<Gate />));
        await vi.waitFor(() => expect(button('workbench')).not.toBeNull());
        expect(page()).toBeNull();

        await act(async () => clouds!.openSetup());
        await vi.waitFor(() => expect(page()).not.toBeNull());
        expect(page()!.dataset.step).toBe('choose');
        await act(async () => root.container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
        expect(page()).toBeNull();
    });

    it('skips the page at the start of the app without a cloud link', async () => {
        function Gate() {
            return useCloudSetupGate(true, NO_LINK, dependencies) ?? <div data-testid="workbench" />;
        }
        await prepare([hyperCloud('server', ConnectionHealth.NOT_STARTED)]);
        await root.render(tree(<Gate />));
        await vi.waitFor(() => expect(button('workbench')).not.toBeNull());
        // The start of the app decides in an effect, what it decided has rendered
        await renderPending();
        expect(page()).toBeNull();
        expect(logins).toEqual([]);
    });

    it('reads a cloud link from the query of the document', () => {
        expect(cloudLinkParameter('?cloud')).toBe('');
        expect(cloudLinkParameter('?flavor=dbcom&cloud=abc')).toBe('abc');
        expect(cloudLinkParameter('')).toBeNull();
        expect(cloudLinkParameter('?zip=abc')).toBeNull();
    });

    describe('a link to a published workbook', () => {
        const WORKBOOK_ID = 'c0ffee00-0000-4000-8000-000000000001';
        const SERVER_PARAMS = hyperCloud('server', ConnectionHealth.ONLINE).params;
        let open: Mock<CloudWorkbooks['open']>;
        beforeEach(() => {
            open = vi.fn<CloudWorkbooks['open']>(async () => 'preview');
        });

        /// The start of the app with a link to the workbook in a store: the path, and the cloud connection unless the
        /// link is a path in the app
        function linkTo(storeId: string, options: { name?: string; connection?: Record<string, unknown> | null; versionId?: string } = {}): CloudLinkLocation {
            const connection = options.connection === undefined ? SERVER_PARAMS as unknown as Record<string, unknown> : options.connection ?? undefined;
            const url = new URL(dashql.cloudLinkURL({ storeId, workbookId: WORKBOOK_ID, versionId: options.versionId, connection, name: options.name }, 'https://dashql.app'));
            return { path: url.pathname, parameter: url.searchParams.get('cloud') };
        }
        /// Install DashQL in the database of the server, returns the id of its store
        async function installServer(): Promise<string> {
            const query = async (sql: string, signal?: AbortSignal) => await connection.query(sql, signal);
            await installCloudStore(query);
            return String((await query(`SELECT CAST(store_id AS text) AS store_id FROM "${CLOUD_DATABASE}"."dashql"."cloud_store"`)).get(0)!.store_id);
        }
        function Gate(props: { link: CloudLinkLocation }) {
            return useCloudSetupGate(true, props.link, { ...dependencies, useOpenCloudWorkbook: () => open }) ?? <div data-testid="workbench" />;
        }

        it('opens the workbook on the cloud with the params and the store of the link', async () => {
            const storeId = await installServer();
            await prepare([hyperCloud('server', ConnectionHealth.ONLINE)]);
            await root.render(tree(<Gate link={linkTo(storeId)} />));
            // The workbench shows also before the gate shows the page: wait for the open, then for the render after it
            await vi.waitFor(() => expect(open).toHaveBeenCalled());
            await vi.waitFor(() => expect(button('workbench')).not.toBeNull());
            expect(open).toHaveBeenCalledExactlyOnceWith('server', WORKBOOK_ID, { versionId: undefined, preview: true, name: 'Linked Workbook' });
        });

        it('refuses a cloud that holds another store', async () => {
            await installServer();
            await prepare([hyperCloud('server', ConnectionHealth.ONLINE)]);
            await root.render(tree(<Gate link={linkTo(crypto.randomUUID())} />));
            await vi.waitFor(() => expect(button('cloud-link-other-store')).not.toBeNull());
            expect(open).not.toHaveBeenCalled();
            await act(async () => button('cloud-link-choose')!.click());
            await vi.waitFor(() => expect(page()!.dataset.step).toBe('choose'));
        });

        it('adds the cloud of the link, logs in and opens the workbook', async () => {
            const storeId = await installServer();
            await prepare([]);
            await root.render(tree(<Gate link={linkTo(storeId, { name: 'Team' })} />));
            await vi.waitFor(() => expect(page()?.dataset.step).toBe('choose'));
            expect(root.container.querySelector('[data-testid="cloud-link-intro"]')!.textContent).toContain('the cloud Team');

            await act(async () => button('cloud-link-add')!.click());
            await vi.waitFor(() => expect(clouds!.clouds).toHaveLength(1));
            const added = appRuntime!.connection(clouds!.clouds[0].connectionId)!;
            expect(added.cloud).toBe(true);
            expect(added.name).toBe('Team');
            expect(dashql.connectionParamsShareEqual(added.params, SERVER_PARAMS)).toBe(true);
            await vi.waitFor(() => expect(page()!.dataset.step).toBe('login'));
            await act(async () => button('cloud-log-in')!.click());
            await vi.waitFor(() => expect(button('workbench')).not.toBeNull());
            expect(open).toHaveBeenCalledExactlyOnceWith(added.connectionId, WORKBOOK_ID, expect.objectContaining({ preview: true }));
        });

        it('opens a workbook of the local cloud in the browser of the local cloud', async () => {
            const query = async (sql: string, signal?: AbortSignal) => await localCloud.query(sql, signal);
            await installCloudStore(query);
            const storeId = String((await query(`SELECT CAST(store_id AS text) AS store_id FROM "${CLOUD_DATABASE}"."dashql"."cloud_store"`)).get(0)!.store_id);
            await prepare([hyperCloud('trial', ConnectionHealth.NOT_STARTED, true)]);
            await root.render(tree(<Gate link={linkTo(storeId, { connection: dashql.localCloudParams<Record<string, unknown>>() })} />));
            // The local cloud logs in without asking
            await vi.waitFor(() => expect(open).toHaveBeenCalled());
            expect(open).toHaveBeenCalledExactlyOnceWith('trial', WORKBOOK_ID, expect.objectContaining({ preview: true }));
            await statements;
            await localCloud.execute(`DROP SCHEMA "dashql"."dashql" CASCADE`);
        });

        it('opens the version of a path in the app on the cloud that holds its store', async () => {
            const storeId = await installServer();
            await prepare([hyperCloud('server', ConnectionHealth.ONLINE)]);
            const versionId = 'c0ffee00-0000-4000-8000-000000000011';
            await root.render(tree(<Gate link={linkTo(storeId, { connection: null, versionId })} />));
            await vi.waitFor(() => expect(open).toHaveBeenCalled());
            expect(open).toHaveBeenCalledExactlyOnceWith('server', WORKBOOK_ID, expect.objectContaining({ versionId, preview: true }));
        });

        it('says that the link is broken', async () => {
            await prepare([]);
            await root.render(tree(<Gate link={{ path: linkTo(crypto.randomUUID()).path, parameter: 'bm8' }} />));
            await vi.waitFor(() => expect(button('cloud-link-error')).not.toBeNull());
            expect(button('cloud-link-error')!.textContent).toContain('the cloud of the link is no JSON');
            expect(button('cloud-link-add')).toBeNull();
        });
    });

    it('shows at the start of the app with a cloud link until the cloud needs nothing', async () => {
        let finishSetup!: () => void;
        function Gate() {
            const [restored, setRestored] = React.useState(false);
            finishSetup = () => setRestored(true);
            return useCloudSetupGate(restored, { path: '/', parameter: '' }, dependencies) ?? <div data-testid="workbench" />;
        }
        await prepare([hyperCloud('server', ConnectionHealth.NOT_STARTED)]);
        await root.render(tree(<Gate />));
        // The page waits for the setup of the app
        await renderPending();
        expect(page()).toBeNull();
        await act(async () => finishSetup());
        await vi.waitFor(() => expect(page()?.dataset.step).toBe('login'));

        await act(async () => button('cloud-log-in')!.click());
        await vi.waitFor(() => expect(installerState()).toBe('missing'));
        await act(async () => button('cloud-installer-run')!.click());
        // Once the tables are current the workbench shows
        await vi.waitFor(() => expect(button('workbench')).not.toBeNull());
        expect(page()).toBeNull();
    });
});
