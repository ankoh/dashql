import * as React from 'react';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as core from '@akohn/dashql';

import { STORAGE_WORKBOOK_FILE } from '@akohn/dashql/platform/storage/storage_backend';
import { WorkbookTestBackend } from '@akohn/dashql/platform/testing/workbook_test_backend';
import { useSharedWorkbookImport } from './shared_workbook_import.js';
import { PlatformEventListenerProvider, usePlatformEventListener } from '../../host/events/event_listener_provider.js';
import type { PlatformEventListener } from '../../host/events/event_listener.js';
import { LoggerProvider } from '../../host/logger_provider.js';
import { DashQLCoreProvider } from '../../host/core_provider.js';
import { HttpClientProvider } from '../../host/http/http_client_provider.js';
import { StorageProvider } from '../../storage/storage_provider.js';
import { WorkbookImportProvider } from '../../workbook/persistence/workbook_import_provider.js';
import { TestRuntime } from '../../tests/test_runtime.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;
beforeAll(async () => { await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED }); });

/// The folder of the shared workbook
const SHARED_URL_BASE = 'https://example.com/shared/';

describe('the import of a shared workbook', () => {
    it('keeps loading through effects that run again and stops with the component', async () => {
        // The fetches of the load wait until they are aborted, the others, e.g. of the core, go through
        const signals: AbortSignal[] = [];
        const fetch = globalThis.fetch;
        const stub = vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
            if (!String(input).startsWith(SHARED_URL_BASE)) return fetch(input, init);
            return new Promise<Response>((_resolve, reject) => {
                const signal = init!.signal!;
                signals.push(signal);
                signal.addEventListener('abort', () => reject(signal.reason));
            });
        });

        let listener!: PlatformEventListener;
        let showsCard = false;
        function Listener() {
            listener = usePlatformEventListener();
            return null;
        }
        function Importer() {
            const opened = React.useRef<Promise<boolean> | null>(null);
            showsCard = useSharedWorkbookImport(false, false, opened) != null;
            return null;
        }
        const root = createRoot(document.createElement('div'));
        // An Activity that hides and shows the import runs the cleanups and the effects once more like StrictMode,
        // which does nothing in the production build of the tests
        const renderWith = (importer: 'none' | 'visible' | 'hidden') => root.render(
            <LoggerProvider>
                <StorageProvider backend={new WorkbookTestBackend()}>
                    <MemoryRouter initialEntries={['/']}>
                        <PlatformEventListenerProvider>
                            <DashQLCoreProvider>
                                <TestRuntime>
                                    <HttpClientProvider>
                                        <WorkbookImportProvider>
                                            <>
                                                <Listener />
                                                {importer !== 'none' && <React.Activity mode={importer}><Importer /></React.Activity>}
                                            </>
                                        </WorkbookImportProvider>
                                    </HttpClientProvider>
                                </TestRuntime>
                            </DashQLCoreProvider>
                        </PlatformEventListenerProvider>
                    </MemoryRouter>
                </StorageProvider>
            </LoggerProvider>,
        );
        try {
            await act(async () => renderWith('none'));
            // The link arrives before the import subscribes, the subscription hands it over
            listener.dispatchWorkbookUrl(`${SHARED_URL_BASE}${STORAGE_WORKBOOK_FILE}`);
            await act(async () => renderWith('visible'));
            act(() => renderWith('hidden'));
            act(() => renderWith('visible'));
            await vi.waitFor(() => expect(signals).toHaveLength(1));
            // The load sets the state of the card in the effect that consumes the link, a later render shows it
            await waitForRender(() => expect(showsCard).toBe(true));
            expect(signals[0].aborted).toBe(false);
            act(() => root.unmount());
            await vi.waitFor(() => expect(signals[0].aborted).toBe(true));
        } finally {
            act(() => root.unmount());
            stub.mockRestore();
        }
    });
});
