import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as core from '@akohn/dashql';
import type { Runtime } from '@akohn/dashql/runtime';
import { useComputeReady, useRuntime } from '@akohn/dashql-react/hooks';
import type { EmbeddedComputeDatabase } from '@akohn/dashql/platform/embedded_database';
import { createDefaultConnectionParamsForConnector, newConnectionFromParams, newDefaultHyperWasmConnection } from '@akohn/dashql/platform/connections/connection_params';
import type { NewConnection } from '@akohn/dashql/platform/connections/connection_state';
import { CONNECTOR_INFOS, ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import { WorkbookTestBackend } from '@akohn/dashql/platform/testing/workbook_test_backend';
import type { WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';

import { EmbeddedDatabaseProvider } from '../host/embedded_database_provider.js';
import { LoggerProvider } from '../host/logger_provider.js';
import { StorageProvider } from '../storage/storage_provider.js';
import { TestRuntime } from '../tests/test_runtime.js';
import { ConnectionSettingsOverlay } from './connection_settings_overlay.js';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;

beforeAll(async () => { await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED }); });

const WORKBOOK_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function Settings(props: { newConnection: (runtime: Runtime) => NewConnection; capture: (runtime: Runtime) => void; onClose: () => void }) {
    const runtime = useRuntime();
    const compute = useComputeReady();
    const anchorRef = React.useRef<HTMLDivElement>(null);
    const [created, setCreated] = React.useState(false);
    const capture = React.useEffectEvent(props.capture);
    const createSource = React.useEffectEvent(props.newConnection);
    React.useEffect(() => {
        runtime.createConnection(createSource(runtime), 'source');
        // The next script of the workbook runs on the connection, that doesn't keep it
        runtime.createWorkbook('source', null, false, undefined, WORKBOOK_ID);
        capture(runtime);
        setCreated(true);
    }, [runtime]);
    return (
        <div ref={anchorRef}>
            {compute && created && <ConnectionSettingsOverlay connectionId="source" isOpen onClose={props.onClose} anchorRef={anchorRef} />}
        </div>
    );
}

const CASES: [string, (runtime: Runtime) => NewConnection][] = [
    ['Trino', runtime => newConnectionFromParams(createDefaultConnectionParamsForConnector(runtime.core, CONNECTOR_INFOS[ConnectorType.TRINO]), { active: true })],
    ['another embedded Hyper', () => newDefaultHyperWasmConnection({ active: true })],
];

for (const [name, newConnection] of CASES) describe(`deleting a connection in its settings: ${name}`, () => {
    let container: HTMLDivElement;
    let root: Root;
    let runtime: Runtime;
    const onClose = vi.fn();
    const button = () => document.querySelector<HTMLButtonElement>('[data-testid="connection-delete"]');

    beforeEach(async () => {
        onClose.mockClear();
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        const setupDatabase = async () => ({ terminate: vi.fn() }) as unknown as EmbeddedComputeDatabase;
        await act(async () => {
            root.render(<LoggerProvider>
                <StorageProvider backend={new WorkbookTestBackend()}>
                    <EmbeddedDatabaseProvider setupDatabase={setupDatabase}>
                        <TestRuntime>
                            <Settings newConnection={newConnection} capture={next => { runtime = next; }} onClose={onClose} />
                        </TestRuntime>
                    </EmbeddedDatabaseProvider>
                </StorageProvider>
            </LoggerProvider>);
        });
        // The connection that the workbooks fall back to
        act(() => { runtime.createConnection(newDefaultHyperWasmConnection({ active: true }), 'embedded'); });
        await vi.waitFor(() => expect(button()?.disabled).toBe(false));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        act(() => root.unmount());
        container.remove();
    });

    it('keeps the connection when the user declines', () => {
        vi.spyOn(window, 'confirm').mockReturnValue(false);
        act(() => button()!.click());
        expect(onClose).not.toHaveBeenCalled();
        expect(runtime.store.get('connection', 'source')).not.toBeNull();
    });

    it('closes the settings, detaches the workbooks and deletes the connection', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        act(() => button()!.click());
        expect(onClose).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(runtime.store.get('connection', 'source')).toBeNull());
        const pending = (runtime.store.get('workbook', WORKBOOK_ID) as WorkbookScripts | null)?.pendingConnectionId;
        expect(pending).toBe('embedded');
        // The last connection to the embedded Hyper stays
        expect(runtime.connectionUsage('embedded')).toMatchObject({ fallback: true, deletable: false });
    });
});
