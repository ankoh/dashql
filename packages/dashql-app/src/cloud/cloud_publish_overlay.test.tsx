import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CloudPublishPanel } from './cloud_publish_overlay.js';
import { clearCloudPublish, trackCloudPublish } from './cloud_publish_status.js';
import { CloudStateProvider } from './cloud_state.js';
import type { CloudPublishRequest, CloudWorkbooks } from './cloud_workbooks.js';
import { createCloudFolder, listCloudEntries, readCloudFolderPath } from './cloud_folders.js';
import type { CloudWorkbookVersion } from './cloud_store.js';
import { CLOUD_DATABASE, installCloudStore, type CloudQuery } from './cloud_store_schema.js';
import { AppConfigProvider, useAppConfig, type AppConfig } from '../config/app_config.js';
import { FlavorProvider } from '../config/flavor_provider.js';
import { ConnectionHealth } from '@akohn/dashql/platform/connections/connection_state';
import type { QueryExecutor } from '@akohn/dashql/platform/connections/query_execution_args';
import type { WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { TestRuntime } from '../tests/test_runtime.js';
import { LoggerProvider } from '../host/logger_provider.js';
import type { HyperDB, HyperDBConnection } from '@akohn/dashql/platform/hyperdb/hyperdb_wasm';
import { StorageProvider } from '../storage/storage_provider.js';
import { WorkbookTestBackend } from '@akohn/dashql/platform/testing/workbook_test_backend';
import { createTestHyperDB, testDatabasePath } from '../tests/hyperdb_test_client.js';
import { clearCloudDatabase } from '../tests/cloud_test_tables.js';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import type { Runtime } from '@akohn/dashql/runtime';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { addTestConnection } from '../tests/test_connections.js';

// The overlay of a publish on a local cloud of the embedded Hyper of the tests: the cloud state looks at the tables
// through the query executor, the folder picker lists them, and a publish of the test reports its steps

let appRuntime: Runtime | null = null;

let database: HyperDB;
let dispose: () => Promise<void>;
let connection: HyperDBConnection;

beforeAll(async () => {
    const test = await createTestHyperDB('dashql-cloud-publish');
    database = test.database;
    dispose = test.dispose;
    const path = await testDatabasePath(`dashql-cloud-publish-${crypto.randomUUID()}.hyper`);
    connection = await database.connect({ defaultDatabase: null, attachedDatabases: [{ path, alias: CLOUD_DATABASE }] });
}, 60_000);
afterAll(async () => {
    await connection?.close();
    await dispose?.();
});

// The session runs one statement at a time
let statements: Promise<unknown> = Promise.resolve();
const query: CloudQuery = (sql, signal) => {
    const result = statements.then(() => connection.query(sql, signal));
    statements = result.catch(() => {});
    return result;
};

const WORKBOOK_ID = 'wb';
const CLOUD_WORKBOOK = 'c0ffee00-0000-4000-8000-000000000001';
const VERSION = { workbookId: CLOUD_WORKBOOK, versionId: 'c0ffee00-0000-4000-8000-000000000011', version: 2 } as CloudWorkbookVersion;

function workbook(linked: boolean): WorkbookScripts {
    return {
        workbookId: WORKBOOK_ID,
        name: 'Sales',
        workbookMetadata: linked ? { cloud: { workbookId: CLOUD_WORKBOOK, versionId: VERSION.versionId, connectionId: 'trial' } } : {},
        cloud: null,
    } as unknown as WorkbookScripts;
}

/// The publishes that the overlay asked for, each finishes when the test says so
const requests: CloudPublishRequest[] = [];
let finish: (version: CloudWorkbookVersion) => void = () => {};

function useTestWorkbooks(): CloudWorkbooks {
    return React.useMemo(() => {
        const refused = async (): Promise<never> => { throw new Error('Not in this test'); };
        return {
            isReady: () => true,
            open: refused,
            importPreview: refused,
            discardPreview: refused,
            publish: (workbookId, request) => {
                requests.push(request);
                return trackCloudPublish(workbookId, request.cloudId, tracker => {
                    tracker.step({ step: 'scripts' });
                    return new Promise(resolve => { finish = resolve; });
                });
            },
            remove: refused,
            list: (_cloudId, request, signal) => listCloudEntries(query, request, { signal }),
            folderPath: (_cloudId, folderId, signal) => readCloudFolderPath(query, folderId, { signal }),
            listVersions: refused,
            createFolder: refused,
            renameFolder: refused,
            deleteFolder: refused,
            move: refused,
            moveFolder: refused,
        };
    }, []);
}

describe('CloudPublishPanel', () => {
    let root: ReturnType<typeof createTestRoot>;
    let config: AppConfig | null;
    const onClose = vi.fn();

    function Capture() {
        appRuntime = useRuntime();
        config = useAppConfig();
        return null;
    }

    const execute: QueryExecutor = (_connectionId, args) => [0, query(args.query, args.abortSignal)];

    beforeEach(async () => {
        await statements;
        await clearCloudDatabase(connection);
        root = createTestRoot();
        config = null;
        requests.length = 0;
        onClose.mockReset();
    });
    afterEach(async () => {
        root.unmount();
        clearCloudPublish(WORKBOOK_ID);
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

    /// Render the panel with the local cloud as the only cloud
    async function renderPanel(health: ConnectionHealth, linked = false) {
        await root.render(tree(null));
        await vi.waitFor(() => expect(config).not.toBeNull());
        await act(async () => {
            await addTestConnection(appRuntime!, { connectionId: 'trial', name: 'Trial', params: appRuntime!.core.localCloudParams(), active: true, cloud: true, health });
        });
        await root.render(tree(
            <CloudPublishPanel workbookScripts={workbook(linked)} onClose={onClose} dependencies={{ useCloudWorkbooks: useTestWorkbooks }} />,
        ));
    }

    const find = (testId: string) => root.container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    const findAll = (testId: string) => [...root.container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];
    const click = async (element: HTMLElement | null | undefined) => await act(async () => element!.click());
    const folders = () => findAll('cloud-publish-folder').map(folder => folder.textContent);
    const path = () => [...find('cloud-publish-path')!.querySelectorAll('button')].map(segment => segment.textContent);
    const step = (id: string) => find(`cloud-publish-step-${id}`)?.dataset.status;

    it('asks to log in to a cloud that is not online', async () => {
        await renderPanel(ConnectionHealth.NOT_STARTED);
        expect(find('cloud-publish-cloud')!.getAttribute('aria-selected')).toBe('true');
        expect(find('cloud-publish-cloud')!.textContent).toContain('Not logged in');
        expect(find('cloud-publish-login')).not.toBeNull();
        expect((find('cloud-publish-start') as HTMLButtonElement).disabled).toBe(true);
        expect(find('cloud-publish-path')).toBeNull();
    });

    it('publishes into the folder that is picked and shows the steps', async () => {
        await installCloudStore(query);
        const reports = await createCloudFolder(query, 'Reports', null);
        await createCloudFolder(query, 'Q1', reports.folderId);
        await renderPanel(ConnectionHealth.ONLINE);

        await vi.waitFor(() => expect(folders()).toEqual(['Reports']));
        // The path starts at the cloud, by its label
        const top = path()[0];
        expect(path()).toHaveLength(1);
        expect(find('cloud-publish-hint')).toBeNull();
        // A workbook that was never published has no versions to add to
        expect(find('cloud-publish-version')).toBeNull();
        await click(findAll('cloud-publish-folder')[0]);
        await vi.waitFor(() => expect(folders()).toEqual(['Q1']));
        expect(path()).toEqual([top, 'Reports']);

        await click(find('cloud-publish-start'));
        expect(requests).toEqual([{ cloudId: 'trial', asNew: true, folderId: reports.folderId }]);
        expect(find('cloud-publish-progress')!.dataset.phase).toBe('publishing');
        expect(step('export')).toBe('Succeeded');
        expect(step('scripts')).toBe('Running');

        await act(async () => { finish(VERSION); });
        await vi.waitFor(() => expect(find('cloud-publish-progress')!.dataset.phase).toBe('published'));
        expect(find(`cloud-publish-step-finish`)!.textContent).toContain('Version 2');
        await click(find('cloud-publish-close'));
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('adds a version to the published workbook of the link, or publishes a new one into a folder', async () => {
        await installCloudStore(query);
        await createCloudFolder(query, 'Reports', null);
        await renderPanel(ConnectionHealth.ONLINE, true);

        await vi.waitFor(() => expect((find('cloud-publish-start') as HTMLButtonElement).disabled).toBe(false));
        expect(find('cloud-publish-version')!.getAttribute('aria-selected')).toBe('true');
        // A new version stays in the folder of its workbook
        expect(find('cloud-publish-path')).toBeNull();
        await click(find('cloud-publish-new'));
        await vi.waitFor(() => expect(folders()).toEqual(['Reports']));
        await click(find('cloud-publish-version'));
        await click(find('cloud-publish-start'));
        expect(requests).toEqual([{ cloudId: 'trial', asNew: false, folderId: null }]);
    });
});
