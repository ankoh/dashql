import * as React from 'react';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type InitialEntry, type Location } from 'react-router-dom';
import * as core from '@akohn/dashql';

import type { Runtime } from '@akohn/dashql/runtime';
import type { ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';
import { WorkbookTestBackend } from '@akohn/dashql/platform/testing/workbook_test_backend';
import { getGlobalLogger, LoggerProvider } from '../host/logger_provider.js';
import { StorageProvider } from '../storage/storage_provider.js';
import { TestRuntime } from '../tests/test_runtime.js';
import { addTestConnection } from '../tests/test_connections.js';
import { WorkbookViewMode, WorkbookViewModeProvider, useWorkbookViewMode, type WorkbookViewModeContextValue } from './workbook_view_mode.js';
import { WorkbookPage } from './workbook_page.js';
import { useGreeterOfGoneWorkbook } from './workbook_creation.js';
import { OPEN_IMPORTED_WORKBOOK, OPEN_LINK_WORKBOOK, SELECT_WORKBOOK, useRouterNavigate, useSelectOpeningWorkbook, workbookPath } from '../app/router.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;
beforeAll(async () => { await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED }); });

const WORKBOOK = '00000000-0000-4000-8000-000000000301';
const NEXT = '00000000-0000-4000-8000-000000000302';
const hyperServer = (endpoint: string) => ({ hyper: { protocol: 'V3_HTTP', endpoint } }) as ConnectionParams;

/// The root with the greeter of a workbook, as the app shows it
const greeter = (workbookId: string): InitialEntry => ({
    pathname: '/',
    state: { setupDone: true, confirmedFinishedSetup: true, workbookId, openingWorkbook: false, importedWorkbookId: null },
});

describe('WorkbookPage view transitions', () => {
    let root: ReturnType<typeof createTestRoot>;
    let runtime: Runtime;
    let location: Location;
    let viewMode: WorkbookViewModeContextValue;
    let navigate: ReturnType<typeof useRouterNavigate>;
    let go: (delta: number) => void;
    let feedMounts: number;
    let feedUnmounts: number;
    let transitions: number;
    let setTransitions: (next: number) => void;
    /// The props of the last render of the views
    let viewsProps: Parameters<NonNullable<React.ComponentProps<typeof WorkbookPage>['views']>>[0];

    /// Capture what is committed, not what is rendered. The router navigates in a transition, which React renders
    /// in slices: a check between two slices would see the location of this component and the page of the old one.
    function Capture() {
        const renderedRuntime = useRuntime();
        const renderedLocation = useLocation();
        const renderedViewMode = useWorkbookViewMode();
        const renderedNavigate = useRouterNavigate();
        const renderedGo = useNavigate();
        const [renderedTransitions, setRenderedTransitions] = React.useState(0);
        // The setter of a state stays the same
        setTransitions = setRenderedTransitions;
        React.useLayoutEffect(() => {
            runtime = renderedRuntime;
            location = renderedLocation;
            viewMode = renderedViewMode;
            navigate = renderedNavigate;
            go = delta => void renderedGo(delta);
            transitions = renderedTransitions;
        });
        return null;
    }

    /// Render what is pending, e.g. a navigation of an effect. The router navigates in a transition, React renders the
    /// pending transitions together: once a transition of the test commits, a navigation that was pending before it,
    /// or that the effects of the last commit started, has committed too.
    async function settle() {
        const next = transitions + 1;
        act(() => React.startTransition(() => setTransitions(next)));
        await waitForRender(() => expect(transitions).toBe(next));
    }

    /// The views page of the workbook, counts its mounts in the commit that mounts it
    function Feed() {
        React.useLayoutEffect(() => {
            feedMounts += 1;
            return () => { feedUnmounts += 1; };
        }, []);
        return <div data-testid="feed" />;
    }

    /// The shells of the workbook, without a session
    function Shells(props: { connectionId: string | null; onPickConnection: (connectionId: string) => void }) {
        return (
            <div data-testid="shell" data-connection-id={props.connectionId ?? ''}>
                <button type="button" data-testid="pick-other" onClick={() => props.onPickConnection('other')} />
            </div>
        );
    }

    const page = (
        <WorkbookPage
            views={props => { viewsProps = props; return <><Feed />{props.area}</>; }}
            shells={props => <Shells connectionId={props.connectionId} onPickConnection={props.onPickConnection} />}
            agent={() => <div data-testid="agent" />}
        />
    );

    /// Show the app at a location with the routes of the page, the page alone by default
    function render(initial: InitialEntry, children: React.ReactNode = page) {
        root.render(
            <LoggerProvider>
                <MemoryRouter initialEntries={[initial]}>
                    <StorageProvider backend={new WorkbookTestBackend()}>
                        <TestRuntime>
                            <WorkbookViewModeProvider>
                                <Capture />
                                {children}
                            </WorkbookViewModeProvider>
                        </TestRuntime>
                    </StorageProvider>
                </MemoryRouter>
            </LoggerProvider>,
        );
    }

    /// Create the connections and a workbook on the first one, with a default view
    async function seed(workbooks: { workbookId: string; ephemeral?: boolean; defaultView?: string }[]) {
        await act(async () => {
            await addTestConnection(runtime, { connectionId: 'database', params: hyperServer('http://database') });
            await addTestConnection(runtime, { connectionId: 'other', params: hyperServer('http://other') });
            for (const workbook of workbooks) {
                runtime.createWorkbook('database', 'Workbook', workbook.ephemeral ?? false, undefined, workbook.workbookId);
                if (workbook.defaultView != null) {
                    runtime.dispatch({ workbook: workbook.workbookId }, { kind: 'setDefaultView', value: { view: workbook.defaultView } });
                }
            }
            runtime.flush();
        });
    }

    /// Promote an ephemeral workbook with its first script
    function promote(workbookId: string) {
        act(() => {
            runtime.dispatch({ workbook: workbookId }, { kind: 'createScript', value: { text: 'select 1', base: '1' } });
            runtime.flush();
        });
    }

    const feed = () => root.container.querySelector('[data-testid="feed"]');
    const shellConnection = () => root.container.querySelector('[data-testid="shell"]')?.getAttribute('data-connection-id');
    const setMode = (mode: WorkbookViewMode) => act(() => viewMode.setMode(mode));

    beforeEach(() => {
        feedMounts = 0;
        feedUnmounts = 0;
        root = createTestRoot();
    });
    afterEach(() => {
        root.unmount();
    });

    it('moves to the path of the workbook once it is promoted', async () => {
        render(greeter(WORKBOOK));
        await seed([{ workbookId: WORKBOOK, ephemeral: true }]);
        expect(feed()).not.toBeNull();
        expect(location.pathname).toBe('/');

        promote(WORKBOOK);
        await waitForRender(() => expect(location.pathname).toBe(workbookPath(WORKBOOK)));
    });

    it('keeps the feed mounted when the root moves to the path of the workbook', async () => {
        render(greeter(WORKBOOK), (
            <Routes>
                <Route index element={page} />
                <Route path="/workbooks/:workbookId" element={page} />
            </Routes>
        ));
        await seed([{ workbookId: WORKBOOK, ephemeral: true }]);
        expect(feedMounts).toBe(1);
        promote(WORKBOOK);
        await waitForRender(() => expect(location.pathname).toBe(workbookPath(WORKBOOK)));
        expect(feedMounts).toBe(1);
        expect(feedUnmounts).toBe(0);
    });

    it('keeps what happened last in every workbook and logs it', async () => {
        render(workbookPath(WORKBOOK));
        await seed([{ workbookId: WORKBOOK }, { workbookId: NEXT }]);
        expect(viewsProps.lastEvent).toBeNull();
        const ran = { source: 'query' as const, text: '1_orders ran', detail: 'in 12 ms', scriptKey: 1 };
        act(() => viewsProps.onEvent(WORKBOOK, ran));
        expect(viewsProps.lastEvent).toBe(ran);
        const buffer = getGlobalLogger()!.buffer;
        expect(buffer.at(buffer.length - 1)).toMatchObject({ target: 'workbook_status', message: '1_orders ran' });

        // Another workbook has its own, the first one still has it when it shows again
        act(() => navigate({ type: SELECT_WORKBOOK, value: NEXT }));
        await waitForRender(() => expect(viewsProps.workbookScripts.workbookId).toBe(NEXT));
        expect(viewsProps.lastEvent).toBeNull();
        act(() => navigate({ type: SELECT_WORKBOOK, value: WORKBOOK }));
        await waitForRender(() => expect(viewsProps.workbookScripts.workbookId).toBe(WORKBOOK));
        expect(viewsProps.lastEvent).toBe(ran);
    });

    it('keeps the feed mounted while the shell and the agent show', async () => {
        render(workbookPath(WORKBOOK));
        await seed([{ workbookId: WORKBOOK }]);
        expect(feedMounts).toBe(1);

        setMode(WorkbookViewMode.Shell);
        await waitForRender(() => expect(shellConnection()).not.toBeUndefined());
        expect(feedUnmounts).toBe(0);

        setMode(WorkbookViewMode.Agent);
        await waitForRender(() => expect(root.container.querySelector('[data-testid="agent"]')).not.toBeNull());
        expect(shellConnection()).toBeUndefined();

        setMode(WorkbookViewMode.Feed);
        await waitForRender(() => expect(root.container.querySelector('[data-testid="agent"]')).toBeNull());
        expect(feedMounts).toBe(1);
        expect(feedUnmounts).toBe(0);
    });

    it('keeps the views page mounted for the Dashboard view', async () => {
        render(workbookPath(WORKBOOK));
        await seed([{ workbookId: WORKBOOK }]);
        setMode(WorkbookViewMode.Dashboard);
        await waitForRender(() => expect(location.search).toBe('?view=dashboard'));

        expect(feedMounts).toBe(1);
        expect(feedUnmounts).toBe(0);
    });

    it('reopens the shell on the picked connection until the workbook changes', async () => {
        render(workbookPath(WORKBOOK));
        await seed([{ workbookId: WORKBOOK }, { workbookId: NEXT }]);
        setMode(WorkbookViewMode.Shell);
        await waitForRender(() => expect(shellConnection()).toBe('database'));

        act(() => (root.container.querySelector('[data-testid="pick-other"]') as HTMLButtonElement).click());
        expect(shellConnection()).toBe('other');

        setMode(WorkbookViewMode.Feed);
        await waitForRender(() => expect(shellConnection()).toBeUndefined());
        setMode(WorkbookViewMode.Shell);
        await waitForRender(() => expect(shellConnection()).toBe('other'));

        act(() => navigate({ type: SELECT_WORKBOOK, value: NEXT }));
        await waitForRender(() => expect(location.pathname).toBe(workbookPath(NEXT, 'shell')));
        expect(shellConnection()).toBe('database');
    });

    it('opens a workbook in its default view once', async () => {
        render(workbookPath(WORKBOOK));
        await seed([{ workbookId: WORKBOOK, defaultView: 'dashboard' }, { workbookId: NEXT, defaultView: 'dataflow' }]);
        await waitForRender(() => expect(viewMode.mode).toBe(WorkbookViewMode.Dashboard));
        // The user picks another view, the workbook stays in it
        setMode(WorkbookViewMode.Feed);
        await waitForRender(() => expect(location.search).toBe(''));
        await settle();
        expect(viewMode.mode).toBe(WorkbookViewMode.Feed);
        // Another workbook opens in its own default view
        act(() => navigate({ type: SELECT_WORKBOOK, value: NEXT }));
        await waitForRender(() => expect(viewMode.mode).toBe(WorkbookViewMode.Dataflow));
    });

    it('opens the default view of a workbook that the app loader selects', async () => {
        // The app loader around the routes selects the workbook that opens
        const Loader = (props: React.PropsWithChildren) => {
            useSelectOpeningWorkbook();
            return props.children;
        };
        render('/', (
            <Loader>
                <Routes>
                    <Route index element={<div />} />
                    <Route path="/workbooks/:workbookId" element={page} />
                </Routes>
            </Loader>
        ));
        await seed([{ workbookId: WORKBOOK, defaultView: 'dashboard' }, { workbookId: NEXT, defaultView: 'dataflow' }]);
        // The router renders a navigation in a transition, the act of the tests doesn't wait for it
        const shown = () => ({
            pathname: location.pathname,
            search: location.search,
            opening: (location.state as { openingWorkbook?: boolean } | null)?.openingWorkbook,
        });
        // A dropped file or a shared link
        await act(async () => navigate({ type: OPEN_IMPORTED_WORKBOOK, value: WORKBOOK }));
        await waitForRender(() => expect(shown()).toEqual({ pathname: workbookPath(WORKBOOK), search: '?view=dashboard', opening: false }));

        // A workbook that the app restores at its start
        await act(async () => navigate({ type: OPEN_LINK_WORKBOOK, value: NEXT }));
        await waitForRender(() => expect(shown()).toEqual({ pathname: workbookPath(NEXT), search: '?view=dataflow', opening: false }));
    });

    it('keeps the view that the URL names and an open shell', async () => {
        render(`${workbookPath(WORKBOOK)}?view=dataflow`);
        await seed([{ workbookId: WORKBOOK, defaultView: 'dashboard' }, { workbookId: NEXT, defaultView: 'dashboard' }]);
        expect(viewMode.mode).toBe(WorkbookViewMode.Dataflow);
        setMode(WorkbookViewMode.Shell);
        await waitForRender(() => expect(location.pathname).toBe(workbookPath(WORKBOOK, 'shell')));
        act(() => navigate({ type: SELECT_WORKBOOK, value: NEXT }));
        await waitForRender(() => expect(location.pathname).toBe(workbookPath(NEXT, 'shell')));
        // The default view of the workbook would show in a navigation of an effect
        await settle();
        expect(viewMode.mode).toBe(WorkbookViewMode.Shell);
    });

    describe('of a workbook that is gone', () => {
        const GREETER = '00000000-0000-4000-8000-000000000303';
        const GREETER_SHOWN = { pathname: '/', workbookId: GREETER };
        let setOpened: (opened: boolean) => void;

        /// The app loader around the page, the app opened its first workbook or still starts
        function Loader(props: React.PropsWithChildren<{ opened: boolean }>) {
            const [opened, setOpenedState] = React.useState(props.opened);
            setOpened = setOpenedState;
            useSelectOpeningWorkbook();
            useGreeterOfGoneWorkbook(opened);
            return props.children;
        }

        const shown = () => ({ pathname: location.pathname, workbookId: (location.state as { workbookId?: string } | null)?.workbookId });

        async function seedWithGreeter(workbookIds: string[]) {
            await act(async () => {
                await addTestConnection(runtime, { connectionId: 'embedded', params: { hyper: { protocol: 'WASM' } } as ConnectionParams });
            });
            await seed([{ workbookId: GREETER, ephemeral: true }, ...workbookIds.map(workbookId => ({ workbookId }))]);
        }

        it('opens the greeter in its place when the history goes back to it', async () => {
            render(greeter(GREETER), <Loader opened>{page}</Loader>);
            await seedWithGreeter([WORKBOOK, NEXT]);
            // An import opens its workbook in two steps, both stay in the history
            act(() => navigate({ type: OPEN_IMPORTED_WORKBOOK, value: WORKBOOK }));
            await waitForRender(() => expect(location.state).toMatchObject({ workbookId: WORKBOOK, openingWorkbook: false }));
            act(() => navigate({ type: SELECT_WORKBOOK, value: NEXT }));
            await waitForRender(() => expect(location.pathname).toBe(workbookPath(NEXT)));
            // A workbook that is still there shows again
            act(() => go(-1));
            await waitForRender(() => expect(location.pathname).toBe(workbookPath(WORKBOOK)));
            await settle();
            expect(location.pathname).toBe(workbookPath(WORKBOOK));
            act(() => go(1));
            await waitForRender(() => expect(location.pathname).toBe(workbookPath(NEXT)));

            await act(async () => { await runtime.removeWorkbook(WORKBOOK); });
            for (let entry = 0; entry < 2; ++entry) {
                const before = location.key;
                act(() => go(-1));
                await waitForRender(() => {
                    expect(location.key).not.toBe(before);
                    expect(shown()).toEqual(GREETER_SHOWN);
                });
                await settle();
                expect(shown()).toEqual(GREETER_SHOWN);
                expect(feed()).not.toBeNull();
            }
            // The greeter replaced both entries, the next workbook is still two steps ahead
            act(() => go(2));
            await waitForRender(() => expect(location.pathname).toBe(workbookPath(NEXT)));
        });

        it('keeps the path while the app starts and opens its first workbook', async () => {
            render(workbookPath(WORKBOOK), <Loader opened={false}>{page}</Loader>);
            await seedWithGreeter([NEXT]);
            await settle();
            expect(location.pathname).toBe(workbookPath(WORKBOOK));
            // The app opened, the navigation to the workbook of the start or of an import is on its way
            act(() => setOpened(true));
            await settle();
            expect(location.pathname).toBe(workbookPath(WORKBOOK));
            act(() => navigate({ type: OPEN_IMPORTED_WORKBOOK, value: NEXT }));
            await waitForRender(() => expect(location.state).toMatchObject({ workbookId: NEXT, openingWorkbook: false }));
            await settle();
            expect(location.pathname).toBe(workbookPath(NEXT));
        });

        it('waits for a workbook that the app navigates to before it is there', async () => {
            render(greeter(GREETER), <Loader opened>{page}</Loader>);
            await seedWithGreeter([]);
            act(() => navigate({ type: OPEN_IMPORTED_WORKBOOK, value: WORKBOOK }));
            await waitForRender(() => expect(location.pathname).toBe(workbookPath(WORKBOOK)));
            await settle();
            expect(location.pathname).toBe(workbookPath(WORKBOOK));
            act(() => {
                runtime.createWorkbook('database', 'Workbook', false, undefined, WORKBOOK);
                runtime.flush();
            });
            await waitForRender(() => expect(location.state).toMatchObject({ workbookId: WORKBOOK, openingWorkbook: false }));
            expect(feed()).not.toBeNull();
        });
    });
});
