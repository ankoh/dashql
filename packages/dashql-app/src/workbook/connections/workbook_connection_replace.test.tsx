import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { EmbeddedDatabaseProvider } from '../../host/embedded_database_provider.js';
import type { EmbeddedComputeDatabase } from '@akohn/dashql/platform/embedded_database';
import { LoggerProvider } from '../../host/logger_provider.js';
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { createQueryResponseStreamMetrics, QueryType, type QueryExecutionResponseStream } from '@akohn/dashql/platform/query/query_execution_state';
import { createTestConnection } from '@akohn/dashql/runtime/testing/connection_fixtures';
import type { Runtime } from '@akohn/dashql/runtime';
import { useComputeReady, useConnections, useRuntime, useWorkbooks } from '@akohn/dashql-react/hooks';

import { TestAppStorage } from '@akohn/dashql/platform/testing/test_app_storage';
import { testWorkbook } from '@akohn/dashql/platform/testing/workbook_test_backend';
import { StorageProvider } from '../../storage/storage_provider.js';
import type { WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import * as core from '@akohn/dashql';
import { newConnectionFromParams, type ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';
import { useReplaceConnections } from './workbook_connection_replace.js';
import { TestRuntime } from '../../tests/test_runtime.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;

beforeAll(async () => { await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED }); });

const WORKBOOK_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

const SOURCE_PARAMS = { trino: { endpoint: 'http://old' } } as ConnectionParams;
const TARGET_PARAMS = { trino: { endpoint: 'http://new' } } as ConnectionParams;

/// A Trino connection without a channel in the runtime of the test
function connection(runtime: Runtime, connectionId: string, params: ConnectionParams): ConnectionState {
    const state = runtime.createConnection(newConnectionFromParams(params, { active: true }), connectionId);
    expect(state.connectionHealth).toBe(ConnectionHealth.NOT_STARTED);
    return state;
}

/// A workbook of the runtime whose next script runs on a connection
function workbook(runtime: Runtime, on: ConnectionState): WorkbookScripts {
    return runtime.createWorkbook(on.connectionId, null, false, undefined, WORKBOOK_ID);
}

interface Api {
    replace: ReturnType<typeof useReplaceConnections>;
    runtime: Runtime;
    connections: ReadonlyMap<string, ConnectionState>;
    workbooks: ReadonlyMap<string, WorkbookScripts>;
}

function Capture(props: { capture: (api: Api) => void }) {
    const connections = useConnections();
    const runtime = useRuntime();
    const workbooks = useWorkbooks();
    const replace = useReplaceConnections();
    const compute = useComputeReady();
    React.useEffect(() => {
        const source = connection(runtime, 'source', SOURCE_PARAMS);
        connection(runtime, 'target', TARGET_PARAMS);
        workbook(runtime, source);
    }, [runtime]);
    React.useLayoutEffect(() => {
        if (compute) props.capture({ replace, runtime, connections, workbooks });
    });
    return null;
}

describe('useReplaceConnections', () => {
    let container: HTMLDivElement;
    let root: Root;
    let api: Api | null;
    let backend: TestAppStorage;

    beforeEach(async () => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        api = null;
        backend = new TestAppStorage();
        await backend.saveWorkbook(WORKBOOK_ID, testWorkbook({
            workbookId: WORKBOOK_ID,
            connections: [{ connectionId: 'source', params: SOURCE_PARAMS }],
        }));
        const setupDatabase = async () => ({ terminate: vi.fn() }) as unknown as EmbeddedComputeDatabase;
        await act(async () => {
            root.render(<LoggerProvider>
                <StorageProvider storage={backend}>
                    <EmbeddedDatabaseProvider setupDatabase={setupDatabase}>
                        <TestRuntime>
                            <Capture capture={next => { api = next; }} />
                        </TestRuntime>
                    </EmbeddedDatabaseProvider>
                </StorageProvider>
            </LoggerProvider>);
        });
        await vi.waitFor(() => expect(api?.workbooks.has(WORKBOOK_ID)).toBe(true));
        await vi.waitFor(() => expect(api?.connections.has('source')).toBe(true));
    });
    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('rewrites the workbook files before it removes the replaced connection', async () => {
        let result!: Awaited<ReturnType<Api['replace']>>;
        await act(async () => { result = await api!.replace(['source'], 'target'); });
        expect(result).toEqual(['source']);
        await vi.waitFor(() => expect(api!.connections.has('source')).toBe(false));
        expect(api!.workbooks.get(WORKBOOK_ID)?.pendingConnectionId).toBe('target');
        // The workbook file names the target before the connection is gone
        const stored = await backend.loadWorkbook(WORKBOOK_ID);
        expect(stored.connections.map(copy => copy.connectionId)).toEqual(['target']);
    });

    it('keeps the replaced connection until the workbook files are written, a repeated replacement removes it', async () => {
        // The workbook is blocked while its files move into a native folder, the move fails later
        let failMove!: (error: Error) => void;
        const moving = new Promise<never>((_, reject) => { failMove = reject; });
        vi.spyOn(backend, 'folderStorage').mockReturnValue({} as never);
        vi.spyOn(backend, 'loadScripts').mockReturnValueOnce(moving);
        const moved = expect(api!.runtime.relocateWorkbook(WORKBOOK_ID, '/Users/me/workbook')).rejects.toThrow('the disk is gone');
        await vi.waitFor(() => expect(api!.runtime.storage.isWorkbookHeld(WORKBOOK_ID)).toBe(true));
        let result!: Awaited<ReturnType<Api['replace']>>;
        await act(async () => { result = await api!.replace(['source'], 'target'); });
        // The workbook moved, its file still names the replaced connection
        expect(result).toEqual([]);
        expect(api!.connections.has('source')).toBe(true);
        expect(api!.workbooks.get(WORKBOOK_ID)?.pendingConnectionId).toBe('target');
        expect((await backend.loadWorkbook(WORKBOOK_ID)).connections.map(copy => copy.connectionId)).toEqual(['source']);

        // Once the workbook writes again, the replacement continues
        failMove(new Error('the disk is gone'));
        await moved;
        await act(async () => { result = await api!.replace(['source'], 'target'); });
        expect(result).toEqual(['source']);
        await vi.waitFor(() => expect(api!.connections.has('source')).toBe(false));
        expect((await backend.loadWorkbook(WORKBOOK_ID)).connections.map(copy => copy.connectionId)).toEqual(['target']);
    });
});

/// A Hyper connection whose queries run until they are cancelled
function runningConnection(connectionId: string) {
    const stream: QueryExecutionResponseStream = {
        cancel: vi.fn(async () => {}),
        getMetrics: createQueryResponseStreamMetrics,
        getSchema: async () => null,
        // eslint-disable-next-line require-yield -- a stream that ends before its first batch
        read: vi.fn<QueryExecutionResponseStream['read']>(async function* (abort) {
            await new Promise(resolve => abort?.addEventListener('abort', resolve, { once: true }));
            abort?.throwIfAborted();
        }),
    };
    /// Create the connection in the runtime of the test
    const database = async (runtime: Runtime) => {
        const state: ConnectionState = await createTestConnection(runtime, {
            connectionId,
            params: { hyper: { protocol: 'V3_GRPC', endpoint: 'http://hyper' } } as ConnectionParams,
            channel: { executeQuery: async () => stream, close: vi.fn() },
        });
        expect(state.connectionHealth).toBe(ConnectionHealth.ONLINE);
    };
    return { database, stream };
}

interface RunningApi {
    execute: Runtime['execute'];
    replace: ReturnType<typeof useReplaceConnections>;
    connections: ReadonlyMap<string, ConnectionState>;
}

function CaptureRunning(props: { databases: ((runtime: Runtime) => Promise<void>)[]; capture: (api: RunningApi) => void }) {
    const connections = useConnections();
    const runtime = useRuntime();
    const execute = runtime.execute.bind(runtime);
    const replace = useReplaceConnections();
    const compute = useComputeReady();
    const [created, setCreated] = React.useState(false);
    const createDatabases = React.useEffectEvent(async () => {
        for (const create of props.databases) await create(runtime);
    });
    React.useEffect(() => {
        void (async () => {
            await createDatabases();
            setCreated(true);
        })();
    }, [runtime]);
    React.useLayoutEffect(() => {
        if (compute && created) props.capture({ execute, replace, connections });
    });
    return null;
}

describe('useReplaceConnections of a connection with running queries', () => {
    let container: HTMLDivElement;
    let root: Root;
    let api: RunningApi | null;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        api = null;
    });
    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('shuts a replaced connection down before deleting it with its folder', async () => {
        const source = runningConnection('source');
        const target = runningConnection('target');
        const setupDatabase = async () => ({ terminate: vi.fn() }) as unknown as EmbeddedComputeDatabase;
        await act(async () => {
            root.render(<LoggerProvider>
                <StorageProvider storage={new TestAppStorage()}>
                    <EmbeddedDatabaseProvider setupDatabase={setupDatabase}>
                        <TestRuntime>
                            <CaptureRunning databases={[source.database, target.database]} capture={next => { api = next; }} />
                        </TestRuntime>
                    </EmbeddedDatabaseProvider>
                </StorageProvider>
            </LoggerProvider>);
        });
        await vi.waitFor(() => expect(api?.connections.has('source')).toBe(true));

        const [, execution] = api!.execute('source', {
            query: 'select 1',
            metadata: { queryType: QueryType.USER_PROVIDED, title: null, description: null, issuer: null, userProvided: true },
        });
        // Catch the cancellation right away, a rejection without a handler fails the page in Firefox
        const settled = execution.then(() => null, (error: unknown) => error);
        await vi.waitFor(() => expect(source.stream.read).toHaveBeenCalledTimes(1));

        await act(async () => {
            await api!.replace(['source'], 'target');
        });
        // The running query was cancelled at the backend and settled before the connection went
        expect(source.stream.cancel).toHaveBeenCalledTimes(1);
        expect(await settled).toMatchObject({ name: 'AbortError' });
        await vi.waitFor(() => expect(api!.connections.has('source')).toBe(false));
        expect(api!.connections.has('target')).toBe(true);
    });
});
