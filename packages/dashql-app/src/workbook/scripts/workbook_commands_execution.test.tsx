import * as React from 'react';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkbookCommands } from './workbook_commands.js';
import { ConnectionHealth } from '@akohn/dashql/platform/connections/connection_state';
import type { ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';
import { createTestRuntime, type TestRuntime } from '@akohn/dashql/runtime/testing/test_runtime';
import { RuntimeContextProvider } from '@akohn/dashql-react/hooks';
import { LoggerProvider } from '../../host/logger_provider.js';
import { workbookPath } from '../../app/router.js';
import { addTestConnection, setTestConnectionHealth } from '../../tests/test_connections.js';
import { WorkbookConnectionAttentionContext } from '../connections/workbook_connection_attention.js';
import { WorkbookViewModeProvider } from '../workbook_view_mode.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

describe('global workbook execution feedback', () => {
    let runtime: TestRuntime;
    let workbookId: string;
    let scriptKey: number;
    let container: HTMLDivElement;
    let root: Root;
    let attention: React.ContextType<typeof WorkbookConnectionAttentionContext>;
    let runScript: ReturnType<typeof vi.spyOn>;
    let runWorkbook: ReturnType<typeof vi.spyOn>;
    let refreshCatalog: ReturnType<typeof vi.spyOn>;
    function Probe() {
        attention = React.useContext(WorkbookConnectionAttentionContext);
        return <span data-active={attention?.active} />;
    }
    const render = (search = '') => act(() => root.render(
        <LoggerProvider>
            <RuntimeContextProvider value={runtime}>
                <MemoryRouter initialEntries={[`${workbookPath(workbookId)}${search}`]}>
                    <WorkbookViewModeProvider>
                        <WorkbookCommands><Probe /></WorkbookCommands>
                    </WorkbookViewModeProvider>
                </MemoryRouter>
            </RuntimeContextProvider>
        </LoggerProvider>,
    ));
    const shortcut = (key: string) => act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true })));
    const connect = () => act(async () => { await setTestConnectionHealth(runtime, 'main', ConnectionHealth.ONLINE); });

    beforeEach(async () => {
        runtime = await createTestRuntime();
        await addTestConnection(runtime, { connectionId: 'main', params: { hyper: {} } as ConnectionParams });
        const workbook = runtime.addWorkbook('main', [['query.sql', 'select 1']]);
        workbookId = workbook.workbookId;
        scriptKey = workbook.scriptKeys[0];
        runScript = vi.spyOn(runtime, 'runScript').mockResolvedValue(undefined as never);
        runWorkbook = vi.spyOn(runtime, 'runWorkbook').mockResolvedValue({ outcome: { failure: null } } as never);
        refreshCatalog = vi.spyOn(runtime, 'refreshCatalog').mockReturnValue(undefined as never);
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });
    afterEach(async () => {
        act(() => root.unmount());
        container.remove();
        await runtime.destroy();
    });

    it('pulses the descendant header signal until the connection of the script is online', async () => {
        render();
        const focused = document.activeElement;
        shortcut('e');
        expect(attention?.active).toBe(true);
        expect(runScript).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(focused);
        await connect();
        await waitForRender(() => expect(attention?.active).toBe(false));
    });

    it('executes on the connection of the selected script', async () => {
        await connect();
        render();
        shortcut('e');
        expect(runScript).toHaveBeenCalledExactlyOnceWith(workbookId, scriptKey, { refresh: undefined });
        expect(runWorkbook).not.toHaveBeenCalled();
        expect(attention?.active).toBe(false);
    });

    it('runs the script of the console with what it needs, like Execute of the bar', () => {
        render('?view=console');
        shortcut('e');
        expect(runWorkbook).toHaveBeenCalledExactlyOnceWith(workbookId, { inputs: undefined, targets: [0] });
        expect(runScript).not.toHaveBeenCalled();
    });

    it('refreshes the catalog of the connection of the selected script once it is online', async () => {
        render();
        shortcut('r');
        expect(refreshCatalog).not.toHaveBeenCalled();
        await connect();
        shortcut('r');
        expect(refreshCatalog).toHaveBeenCalledExactlyOnceWith('main', true);
    });
});
