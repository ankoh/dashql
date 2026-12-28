import * as React from 'react';
import * as core from '@akohn/dashql';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { DndContext, KeyboardSensor, useDraggable, useSensor, useSensors } from '@dnd-kit/core';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Runtime } from '@akohn/dashql/runtime';
import type { EmbeddedComputeDatabase } from '@akohn/dashql/platform/embedded_database';
import type { ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import type { WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { WorkbookTestBackend } from '@akohn/dashql/platform/testing/workbook_test_backend';
import { analyzeWorkbook } from '@akohn/dashql/runtime/testing/test_runtime';
import { workbookPath } from '../../app/router.js';
import { WorkbookViewsPage } from './workbook_views_page.js';
import { WorkbookViewMode, WorkbookViewModeProvider, useWorkbookViewMode, type WorkbookViewModeContextValue } from '../workbook_view_mode.js';
import { AppConfigProvider, useAppConfig, useAppReconfigure, type AppConfig } from '../../config/app_config.js';
import { EmbeddedDatabaseProvider } from '../../host/embedded_database_provider.js';
import { LoggerProvider } from '../../host/logger_provider.js';
import { StorageProvider } from '../../storage/storage_provider.js';
import { TestRuntime } from '../../tests/test_runtime.js';
import { addTestConnection, pendingTestChannel } from '../../tests/test_connections.js';
import { WorkbookPromptPlacement } from '../feed/workbook_prompt.js';
import { WorkbookPromptSize } from '../status/workbook_status_bar.js';
import { scriptSelectionOf } from '../scripts/script_selection.js';
import { useConnectionOverview, ConnectionOverviewProvider, type ConnectionOverview } from './connection_overview.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;
beforeAll(async () => { await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED }); });

const WORKBOOK = '00000000-0000-4000-8000-000000000501';
const trino = (endpoint: string) => ({ trino: { endpoint } }) as ConnectionParams;

type PageProps = React.ComponentProps<typeof WorkbookViewsPage>;
/// The props of a slot of the page
type SlotProps<K extends 'feed' | 'prompt' | 'dashboard' | 'dataflow' | 'console' | 'workbench'> = Parameters<NonNullable<PageProps[K]>>[0];

/// The props of the last render of the stand-ins of the slots: the views need editors, charts or the storage of the app
const slots = {
    feed: null as SlotProps<'feed'> | null,
    prompt: null as SlotProps<'prompt'> | null,
    dashboard: null as SlotProps<'dashboard'> | null,
    dataflow: null as SlotProps<'dataflow'> | null,
    console: null as SlotProps<'console'> | null,
    workbench: null as SlotProps<'workbench'> | null,
};
const STAND_INS: Pick<PageProps, 'feed' | 'prompt' | 'dashboard' | 'dataflow' | 'console' | 'workbench'> = {
    feed: props => { slots.feed = props; return null; },
    prompt: props => { slots.prompt = props; return null; },
    dashboard: props => { slots.dashboard = props; return <div data-testid="dashboard" />; },
    dataflow: props => { slots.dataflow = props; return <div data-testid="dataflow" />; },
    console: props => { slots.console = props; return <div data-testid="console" />; },
    workbench: props => { slots.workbench = props; return <nav data-testid="workbench" />; },
};

/// The label of a button of the view switch, its tooltip
function viewLabel(button: HTMLButtonElement): string | null {
    const id = button.getAttribute('aria-labelledby');
    return button.getAttribute('aria-label') ?? (id != null ? document.getElementById(id)?.textContent ?? null : null);
}

/// What the providers of a render hold
interface Captured {
    runtime: Runtime;
    viewMode: WorkbookViewModeContextValue;
    config: AppConfig | null;
    reconfigure: ReturnType<typeof useAppReconfigure>;
    pathname: string;
    navigate: NavigateFunction;
    /// Open an overview like the overlay of the connections in the stripe
    setOverview: (overview: ConnectionOverview | null) => void;
    /// A state of the test that it changes in a transition
    transitions: number;
    setTransitions: (next: number) => void;
}

/// Records in an effect, not in the render: React renders a transition before it commits it, and runs the effects of the
/// commit in a later task. The test sees a view mode once the page listens to the keys with it.
function Capture(props: { into: Captured }) {
    const runtime = useRuntime();
    const viewMode = useWorkbookViewMode();
    const config = useAppConfig();
    const reconfigure = useAppReconfigure();
    const { pathname } = useLocation();
    const navigate = useNavigate();
    const [, setOverview] = useConnectionOverview();
    const [transitions, setTransitions] = React.useState(0);
    const { into } = props;
    React.useEffect(() => {
        Object.assign(into, { runtime, viewMode, config, reconfigure, pathname, navigate, setOverview, transitions, setTransitions } satisfies Captured);
    }, [into, runtime, viewMode, config, reconfigure, pathname, navigate, setOverview, transitions]);
    return null;
}

/// The page in the providers of the app on a runtime of the test: the app config, a router, the storage, a compute
/// database that is ready at once, the view mode and the open overview
function app(into: Captured, children: React.ReactNode) {
    return (
        <LoggerProvider>
            <AppConfigProvider>
                <MemoryRouter initialEntries={[workbookPath(WORKBOOK)]}>
                    <StorageProvider backend={new WorkbookTestBackend()}>
                        <EmbeddedDatabaseProvider setupDatabase={async () => ({ terminate: vi.fn() }) as unknown as EmbeddedComputeDatabase}>
                            <TestRuntime>
                                <WorkbookViewModeProvider>
                                    <ConnectionOverviewProvider>
                                        <Capture into={into} />
                                        {children}
                                    </ConnectionOverviewProvider>
                                </WorkbookViewModeProvider>
                            </TestRuntime>
                        </EmbeddedDatabaseProvider>
                    </StorageProvider>
                </MemoryRouter>
            </AppConfigProvider>
        </LoggerProvider>
    );
}

/// The connections of a test and a workbook with one script on the first one. `main` is a Hyper of the host, online
/// with a channel whose queries run until they are cancelled, `lake` a Trino that is not connected.
async function seed(runtime: Runtime) {
    await act(async () => {
        await addTestConnection(runtime, { connectionId: 'main', params: { hyper: {} } as ConnectionParams, health: ConnectionHealth.ONLINE, channel: pendingTestChannel() });
        await addTestConnection(runtime, { connectionId: 'lake', params: trino('http://lake') });
        runtime.createWorkbook('main', 'Workbook', false, undefined, WORKBOOK);
        runtime.dispatch({ workbook: WORKBOOK }, { kind: 'createScript', value: { text: 'select 1', base: '01_alpha' } });
        analyzeWorkbook(runtime, WORKBOOK);
    });
}

/// The page as the workbook page shows it
function Page(props: Partial<PageProps> & Pick<PageProps, 'workbookScripts' | 'connection'>) {
    const scriptConnections = new Map(props.connection == null ? [] : [[props.connection.connectionId, props.connection]]);
    return <WorkbookViewsPage modifyWorkbookScripts={vi.fn()} scriptConnections={scriptConnections} lastEvent={null} onEvent={vi.fn()}
        {...STAND_INS} {...props} />;
}

describe('WorkbookViewsPage', () => {
    let root: ReturnType<typeof createTestRoot>;
    let container: HTMLDivElement;
    const captured = {} as Captured;

    /// The workbook of the test, the view of the runtime
    const scripts = (): WorkbookScripts => captured.runtime.store.get('workbook', WORKBOOK)!;
    /// A connection of the test, the view of the runtime
    const connection = (connectionId: string): ConnectionState => captured.runtime.store.get('connection', connectionId)!;
    const mode = () => captured.viewMode.mode;
    /// The view mode is part of the URL, the router navigates in a transition
    const expectMode = (expected: WorkbookViewMode) => waitForRender(() => expect(mode()).toBe(expected));
    const setMode = async (next: WorkbookViewMode) => {
        act(() => captured.viewMode.setMode(next));
        await expectMode(next);
    };
    /// Render what is pending, e.g. a navigation that would change the view mode. The router navigates in a transition,
    /// React renders the pending transitions together: once a transition of the test commits, a navigation that was
    /// pending before it has committed too.
    const settle = async () => {
        const next = captured.transitions + 1;
        act(() => React.startTransition(() => captured.setTransitions(next)));
        await waitForRender(() => expect(captured.transitions).toBe(next));
    };
    const show = (page: React.ReactNode) => root.render(app(captured, page));

    beforeEach(async () => {
        for (const key of Object.keys(slots) as (keyof typeof slots)[]) slots[key] = null;
        root = createTestRoot();
        container = root.container;
        await show(null);
        await seed(captured.runtime);
    });
    afterEach(() => {
        root.unmount();
    });

    it('does not request automatic feed scrolling', async () => {
        await show(<Page workbookScripts={scripts()} connection={null} />);
        expect(slots.feed).not.toBeNull();
        expect(slots.feed).not.toHaveProperty('scrollTarget');
    });

    it('attaches the files picked in its menu and tells the prompt and the feed', async () => {
        await vi.waitFor(() => expect(captured.config).not.toBeNull());
        act(() => captured.reconfigure(config => config == null ? null : { ...config, settings: { ...config.settings, experimental_file_attachments: true } }));
        const onEvent = vi.fn();
        const main = { ...connection('main'), readsAttachments: true };
        await show(<Page workbookScripts={scripts()} connection={main} onEvent={onEvent} />);
        const pick = (...names: string[]) => {
            const input = container.querySelector<HTMLInputElement>('input[aria-label="Attach files to the workbook"]')!;
            const files = new DataTransfer();
            for (const name of names) files.items.add(new File(['PAR1'], name));
            input.files = files.files;
            act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
        };
        type Outcome = Awaited<ReturnType<Runtime['attachFiles']>>;
        let attached: (outcome: Outcome) => void = () => {};
        let failed: (error: Error) => void = () => {};
        const attachFiles = vi.spyOn(captured.runtime, 'attachFiles')
            .mockImplementation(() => new Promise<Outcome>((resolve, reject) => { attached = resolve; failed = reject; }));
        expect(slots.prompt?.attachingFiles).toBe(0);

        // The prompt shows the files while they are attached, the files that are no Parquet files are refused
        pick('sales.parquet', 'notes.txt');
        expect(attachFiles.mock.calls[0][0]).toBe(WORKBOOK);
        expect(attachFiles.mock.calls[0][1].map(file => file.name)).toEqual(['sales.parquet', 'notes.txt']);
        expect(slots.prompt?.attachingFiles).toBe(2);
        await act(async () => attached({ attached: [{ name: 'sales', fileName: 'sales.parquet' }], refused: ['notes.txt'] } as unknown as Outcome));
        await waitForRender(() => expect(slots.prompt?.attachingFiles).toBe(0));
        expect(slots.feed?.attachmentError).toBe('Only Parquet files can be attached: notes.txt');
        expect(onEvent.mock.calls).toEqual([
            [WORKBOOK, { source: 'files', text: 'Only Parquet files can be attached', detail: 'notes.txt', failed: true }],
            [WORKBOOK, { source: 'files', text: 'Attached sales.parquet' }],
        ]);

        // The next files clear the error, files of another workbook don't count
        pick('more.parquet');
        expect(slots.feed?.attachmentError).toBeNull();
        expect(slots.prompt?.attachingFiles).toBe(1);
        await show(<Page workbookScripts={{ ...scripts(), workbookId: 'other' }} connection={main} onEvent={onEvent} />);
        expect(slots.prompt?.attachingFiles).toBe(0);
        await act(async () => failed(new Error('no space')));
        await waitForRender(() => expect(slots.feed?.attachmentError).toBe('Adding attachment failed'));
        expect(onEvent).toHaveBeenLastCalledWith(WORKBOOK, { source: 'files', text: 'Adding an attachment failed', detail: 'no space', failed: true });
    });

    it('runs the workbook once its connections are idle', async () => {
        const executeAll = () => container.querySelector<HTMLButtonElement>('[data-testid="execute-all"]')!;
        const render = (main: ConnectionState | null, workbook = scripts()) => show(<Page workbookScripts={workbook} connection={main} />);
        await render(null);
        expect(executeAll().disabled).toBe(true);
        // The compute database that reads the cached results is set up a moment later
        await render(connection('main'));
        await vi.waitFor(() => expect(executeAll().disabled).toBe(false));
        await render({ ...connection('main'), queriesActiveOrdered: [1] });
        expect(executeAll().disabled).toBe(true);
        // A connection that is connecting would join a moment later, the run waits for it
        await render({ ...connection('main'), connectionHealth: ConnectionHealth.CONNECTING });
        expect(executeAll().disabled).toBe(true);
        // An empty workbook has nothing to run
        await render(connection('main'), { ...scripts(), scriptOrder: [], scriptKeys: [] });
        expect(executeAll().disabled).toBe(true);
    });

    it('runs while the connections of the scripts are not connected, they serve their cached results', async () => {
        const main = connection('main');
        const lake = connection('lake');
        // The script runs on another connection than the one of the composer
        const workbook = { ...scripts(), scriptConnections: ['lake'], connectionIds: ['lake'] } as WorkbookScripts;
        await show(<Page workbookScripts={workbook} connection={main} scriptConnections={new Map([['main', main], ['lake', lake]])} />);
        const button = container.querySelector<HTMLButtonElement>('[data-testid="execute-all"]')!;
        await vi.waitFor(() => expect(button.disabled).toBe(false));
        expect(button.getAttribute('aria-label')).toBe('Execute All');
    });

    it('starts and stops the run of the workbook', async () => {
        await show(<Page workbookScripts={scripts()} connection={connection('main')} />);
        const executeAll = container.querySelector<HTMLButtonElement>('[data-testid="execute-all"]')!;
        await vi.waitFor(() => expect(executeAll.disabled).toBe(false));
        await act(async () => executeAll.click());
        // The query of the script runs until it is cancelled
        await vi.waitFor(() => expect(container.querySelector('[data-testid="execution-status"]')?.getAttribute('data-phase')).toBe('running'));
        const stop = container.querySelector<HTMLButtonElement>('[data-testid="stop-execution"]')!;
        expect(stop).toBe(executeAll);
        await act(async () => stop.click());
        await vi.waitFor(() => expect(container.querySelector('[data-testid="execution-status"]')?.getAttribute('data-phase')).toBe('cancelled'));
        expect(container.querySelector('[data-testid="execute-all"]')).toBe(executeAll);
    });

    it('executes the script of the console with what it needs', async () => {
        await setMode(WorkbookViewMode.Console);
        await show(<Page workbookScripts={scripts()} connection={connection('main')} />);
        const execute = container.querySelector<HTMLButtonElement>('[data-testid="execute-all"]')!;
        expect(execute.textContent).toBe('Execute');
        expect(execute.getAttribute('aria-label')).toBe('Execute 01_alpha with what it needs');
        const runWorkbook = vi.spyOn(captured.runtime, 'runWorkbook');
        await vi.waitFor(() => expect(execute.disabled).toBe(false));
        await act(async () => execute.click());
        expect(runWorkbook).toHaveBeenCalledWith(WORKBOOK, { inputs: undefined, targets: [0] });
        await act(async () => captured.runtime.stopRun(WORKBOOK));
        await vi.waitFor(() => expect(container.querySelector('[data-testid="execution-status"]')?.getAttribute('data-phase')).toBe('cancelled'));
        // Run of the keys of SQL of the console makes the same run
        runWorkbook.mockClear();
        await act(async () => slots.console?.onRun?.());
        expect(runWorkbook).toHaveBeenCalledWith(WORKBOOK, { inputs: undefined, targets: [0] });
        await act(async () => captured.runtime.stopRun(WORKBOOK));
        await vi.waitFor(() => expect(container.querySelector('[data-testid="execution-status"]')?.getAttribute('data-phase')).toBe('cancelled'));
        // The other views execute the whole workbook
        await setMode(WorkbookViewMode.Feed);
        expect(container.querySelector('[data-testid="execute-all"]')?.textContent).toBe('Execute All');
    });

    it('keeps the view switch and execution controls inside mobile and desktop headers', async () => {
        const frame = document.createElement('iframe');
        frame.style.height = '600px';
        document.body.appendChild(frame);
        const frameDocument = frame.contentDocument!;
        const style = frameDocument.createElement('style');
        style.textContent = Array.from(document.styleSheets)
            .flatMap(sheet => Array.from(sheet.cssRules).map(rule => rule.cssText)).join('\n');
        frameDocument.head.appendChild(style);
        frameDocument.body.style.margin = '0';
        const host = frameDocument.createElement('div');
        host.style.height = '600px';
        frameDocument.body.appendChild(host);
        const frameRoot: Root = createRoot(host);
        // The page in the frame has a runtime of its own
        const frameCaptured = {} as Captured;
        // The async act commits what the render scheduled
        const render = (page: React.ReactNode) => act(async () => { frameRoot.render(app(frameCaptured, page)); });
        try {
            await render(null);
            await seed(frameCaptured.runtime);
            // The frame loads the fonts of the copied styles on first use and lays out with others meanwhile
            await Promise.all(Array.from(frameDocument.fonts, face => face.load()));
            const page = () => (
                <Page workbookScripts={frameCaptured.runtime.store.get('workbook', WORKBOOK)!} connection={frameCaptured.runtime.store.get('connection', 'main')} />
            );
            for (const busy of [false, true]) {
                if (busy) {
                    // The query of the script runs until the runtime goes
                    const executeAll = host.querySelector<HTMLButtonElement>('[data-testid="execute-all"]')!;
                    await vi.waitFor(() => expect(executeAll.disabled).toBe(false));
                    await act(async () => executeAll.click());
                    await vi.waitFor(() => expect(host.querySelector('[data-testid="stop-execution"]')).not.toBeNull());
                }
                for (const width of [320, 375, 800, 1024, 1440]) {
                    frame.style.width = `${width}px`;
                    await render(page());
                    // A compact frame switches the views in the tab bar at the bottom, the header keeps Execute All
                    const compact = width < 840;
                    const selectors = [busy ? '[data-testid="stop-execution"]' : '[data-testid="execute-all"]'];
                    if (!compact) selectors.push('[data-testid="workbook-view-switch"]');
                    // The header and the tab bar hold their controls before they are measured
                    await waitForRender(() => {
                        for (const selector of [...selectors, '[data-testid="workbook-tab-bar"]']) expect(host.querySelector(selector), selector).not.toBeNull();
                    });
                    const header = host.querySelector('header')!;
                    const bounds = header.getBoundingClientRect();
                    expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth);
                    const controls = selectors.map(selector => host.querySelector(selector)!);
                    for (const control of controls) {
                        const rect = control.getBoundingClientRect();
                        expect(rect.width).toBeGreaterThan(0);
                        expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
                        expect(rect.right).toBeLessThanOrEqual(bounds.right);
                        expect(rect.bottom).toBeLessThanOrEqual(bounds.bottom);
                    }
                    const tabBar = host.querySelector('[data-testid="workbook-tab-bar"]')!.getBoundingClientRect();
                    if (compact) {
                        expect(tabBar.width).toBeGreaterThan(0);
                        expect(tabBar.right).toBeLessThanOrEqual(bounds.right);
                        expect(tabBar.top).toBeGreaterThan(bounds.bottom);
                    } else {
                        expect(tabBar.width).toBe(0);
                    }
                }
            }
        } finally {
            act(() => frameRoot.unmount());
            frame.remove();
        }
    });

    it('uses one header for the workbench toggle, view switcher, and workbook actions', async () => {
        const workbookScripts = scripts();
        await show(<Page workbookScripts={workbookScripts} connection={connection('main')} />);

        const header = container.querySelector('header')!;
        expect(container.querySelectorAll('header')).toHaveLength(1);
        expect(header.querySelector('[data-testid="workbook-view-switch"]')).not.toBeNull();
        // Save .dashql file sits next to the menu of the workbook actions
        const menuButton = header.querySelector<HTMLButtonElement>('[data-testid="workbook-actions"]')!;
        const exportButton = header.querySelector<HTMLButtonElement>('[data-testid="export-workbook"]')!;
        expect(menuButton).not.toBeNull();
        expect(exportButton).not.toBeNull();
        // A local workbook is shared by publishing it, the link belongs to the published workbook
        const exportOverlay = () => document.querySelector('button[aria-label="Save File"]');

        act(() => exportButton.click());
        expect(exportOverlay()).not.toBeNull();
        expect(exportButton.getAttribute('aria-expanded')).toBe('true');
        act(() => exportButton.click());
        expect(exportOverlay()).toBeNull();

        // The menu holds Save .dashql file, it opens at the menu button
        const action = (name: string) => document.querySelector<HTMLButtonElement>(`[data-testid="workbook-action"][data-action="${name}"]`);
        act(() => menuButton.click());
        // Attach Data is experimental
        expect(action('attach')).toBeNull();
        expect(action('share-url')).toBeNull();
        act(() => action('export')!.click());
        expect(exportOverlay()).not.toBeNull();
        // The export opened from the menu, not from its button
        expect(exportButton.getAttribute('aria-expanded')).toBe('false');
        // Storage lives in the workbook row menu of the workbench
        expect(header.querySelector('[data-testid="workbook-storage"]')).toBeNull();
    });

    it('hides the workbench and shows it again from the toggle of the bar', async () => {
        // The setting of the workbench is saved in the app config, it is downloaded first
        await vi.waitFor(() => expect(captured.config).not.toBeNull());
        await show(<Page workbookScripts={scripts()} connection={connection('main')} />);
        const toggle = container.querySelector<HTMLButtonElement>('header [data-testid="workbench-toggle"]')!;
        const workbench = () => container.querySelector<HTMLElement>('[data-testid="workbench"]')!;
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        expect(toggle.getAttribute('aria-label')).toBe('Hide workbench');
        expect(workbench().checkVisibility()).toBe(true);

        act(() => toggle.click());
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(toggle.getAttribute('aria-label')).toBe('Show workbench');
        // The workbench stays mounted and keeps its state, nothing takes its place
        expect(workbench().checkVisibility()).toBe(false);
        expect(container.querySelector('aside')!.getBoundingClientRect().width).toBe(0);

        act(() => toggle.click());
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        expect(workbench().checkVisibility()).toBe(true);
    });

    it('starts the bar with the workbench and the execution and ends it with the actions and the views, apart', async () => {
        const render = (workbookScripts: WorkbookScripts, main: ConnectionState | null) => show(<Page workbookScripts={workbookScripts} connection={main} />);
        await render(scripts(), connection('main'));
        const header = container.querySelector('header')!;
        const buttons = Array.from(header.querySelectorAll('button'));
        expect(buttons[0]?.dataset.testid).toBe('workbench-toggle');
        // The groups at the start, separated: the workbench, then Execute All with its status
        const start = () => Array.from(header.children).slice(0, 3).map(child => child.getAttribute('data-testid'));
        expect(start()).toEqual(['workbook-workbench-group', 'workbook-bar-separator', 'workbook-execution-group']);
        expect(header.querySelector('[data-testid="workbook-workbench-group"] [data-testid="workbench-toggle"]')).not.toBeNull();
        expect(header.querySelector('[data-testid="workbook-execution-group"] [data-testid="execute-all"]')).not.toBeNull();
        expect(header.querySelector('[data-testid="workbook-execution-group"] [data-testid="execution-status"]')).not.toBeNull();
        // The groups at the end, separated: the actions, the views with the arrows that step through them. The connections
        // of the workbook head its views, the connections of the app open from the stripe.
        const end = () => Array.from(header.querySelector('[data-testid="workbook-views-group"]')!
            .parentElement!.children).map(child => child.getAttribute('data-testid'));
        expect(end()).toEqual(['workbook-actions-group', 'workbook-bar-separator', 'workbook-views-group']);
        expect(header.querySelector('[data-testid="workbook-connection"], [data-testid="workbook-connections-button"]')).toBeNull();
        expect(header.querySelector('[data-testid="workbook-actions-group"] [data-testid="workbook-actions"]')).not.toBeNull();
        expect(header.querySelector('[data-testid="workbook-views-group"] [data-testid="workbook-view-switch"]')).not.toBeNull();
        expect(buttons[buttons.length - 1]?.dataset.testid).toBe('workbook-view-next');

        // An ephemeral workbook has neither an execution nor actions, only its views
        await render({ ...scripts(), ephemeral: true }, connection('main'));
        expect(start()[0]).toBe('workbook-workbench-group');
        expect(start()[1]).not.toBe('workbook-bar-separator');
        expect(end()).toEqual(['workbook-views-group']);
    });

    it('hides the workbook controls while a connection overview is open', async () => {
        await show(<Page workbookScripts={scripts()} connection={connection('main')} />);
        const header = container.querySelector('header')!;
        const workbookControls = ['workbook-view-switch', 'execute-all', 'workbook-actions'];
        for (const testId of workbookControls) expect(header.querySelector(`[data-testid="${testId}"]`)).not.toBeNull();

        act(() => captured.setOverview({ workbookId: WORKBOOK, connectionId: 'lake' }));
        expect(container.querySelector('[data-testid="connection-metrics-unavailable"]')).not.toBeNull();
        for (const testId of workbookControls) expect(header.querySelector(`[data-testid="${testId}"]`)).toBeNull();

        act(() => slots.workbench!.onCloseOverview!());
        expect(container.querySelector('[data-testid="connection-metrics-unavailable"]')).toBeNull();
        for (const testId of workbookControls) expect(header.querySelector(`[data-testid="${testId}"]`)).not.toBeNull();
    });

    it('bookmarks the view that the workbook opens in', async () => {
        const modify = vi.fn();
        const render = (defaultView: string) => show(<Page workbookScripts={{ ...scripts(), defaultView } as WorkbookScripts}
            modifyWorkbookScripts={modify} connection={null} />);
        const bookmark = () => container.querySelector<HTMLButtonElement>('[data-testid="workbook-view-default"]')!;
        // The feed is the default view, it can't be bookmarked away. A name that the app doesn't know opens the feed.
        await render('feed');
        expect(bookmark().getAttribute('aria-pressed')).toBe('true');
        act(() => bookmark().click());
        expect(modify).not.toHaveBeenCalled();
        // The dashboard shows, the bookmark makes it the default view
        await setMode(WorkbookViewMode.Dashboard);
        expect(bookmark().getAttribute('aria-pressed')).toBe('false');
        act(() => bookmark().click());
        expect(modify).toHaveBeenLastCalledWith({ kind: 'setDefaultView', value: { view: 'dashboard' } });
        // The bookmarked dashboard returns the workbook to the feed
        await render('dashboard');
        expect(bookmark().getAttribute('aria-pressed')).toBe('true');
        act(() => bookmark().click());
        expect(modify).toHaveBeenLastCalledWith({ kind: 'setDefaultView', value: { view: null } });
        // The bookmark sits left of the arrow before the switch
        const previous = container.querySelector('[data-testid="workbook-view-previous"]')!;
        expect(bookmark().compareDocumentPosition(previous) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('keeps the view switch in the header while the workbook is ephemeral', async () => {
        const ephemeral = { ...scripts(), ephemeral: true, scriptOrder: [], scriptKeys: [], scriptConnections: [], scriptRefs: {} } as unknown as WorkbookScripts;
        await show(<Page workbookScripts={ephemeral} connection={connection('main')} />);
        const header = container.querySelector('header')!;
        expect(header.querySelector('[data-testid="workbook-view-switch"]')).not.toBeNull();
        for (const control of ['execute-all', 'workbook-actions', 'export-workbook', 'workbook-view-default']) {
            expect(header.querySelector(`[data-testid="${control}"]`)).toBeNull();
        }
        await settle();
        expect(mode()).toBe(WorkbookViewMode.Feed);
    });

    it.each([WorkbookViewMode.Console, WorkbookViewMode.Dashboard, WorkbookViewMode.Dataflow])('stays in a view while the workbook is ephemeral (%s)', async view => {
        await setMode(view);
        const ephemeral = { ...scripts(), ephemeral: true, scriptOrder: [], scriptKeys: [], scriptConnections: [], scriptRefs: {} } as unknown as WorkbookScripts;
        await show(<Page workbookScripts={ephemeral} connection={null} />);
        await settle();
        expect(mode()).toBe(view);
        expect(container.querySelector('[data-testid="workbook-view-switch"]')).not.toBeNull();
    });

    it('switches between Workbook and Dashboard from the content view bar', async () => {
        await show(<Page workbookScripts={scripts()} connection={null} />);
        const buttons = container.querySelectorAll<HTMLButtonElement>('[data-testid="workbook-view-switch"] button');
        expect(buttons[0]?.getAttribute('aria-current')).toBe('true');
        act(() => buttons[1]?.click());
        await expectMode(WorkbookViewMode.Dashboard);
    });

    it('renders the Dashboard beneath the view bar without activating the feed', async () => {
        await setMode(WorkbookViewMode.Dashboard);
        const workbookScripts = scripts();
        const modifyWorkbookScripts = vi.fn();
        // The workbook page is active in the feed only, like in the app
        await show(<Page workbookScripts={workbookScripts} modifyWorkbookScripts={modifyWorkbookScripts} connection={null} />);

        expect(container.querySelector('[data-testid="dashboard"]')).not.toBeNull();
        expect(slots.dashboard).toMatchObject({ workbookScripts, modifyWorkbookScripts });
        expect(slots.feed?.active).toBe(false);
        // The prompt shrinks to the bar of Wobble over the dashboard
        expect(slots.prompt?.placement).toBe(WorkbookPromptPlacement.Overlay);
        const switchButtons = () => container.querySelectorAll<HTMLButtonElement>('[data-testid="workbook-view-switch"] button');
        expect(switchButtons()[1]?.getAttribute('aria-current')).toBe('true');
        // A connection overview hides the bar with the dashboard
        act(() => captured.setOverview({ workbookId: WORKBOOK, connectionId: 'lake' }));
        expect(slots.prompt?.placement).toBe(WorkbookPromptPlacement.Hidden);
        act(() => slots.workbench!.onCloseOverview!());
        act(() => switchButtons()[0]?.click());
        await expectMode(WorkbookViewMode.Feed);
    });

    it('leaves the feed and the prompt inactive while the shell is open', async () => {
        await show(<Page workbookScripts={scripts()} connection={null} />);
        expect(slots.feed?.active).toBe(true);
        await setMode(WorkbookViewMode.Shell);
        expect(slots.feed?.active).toBe(false);
        expect(slots.prompt?.placement).toBe(WorkbookPromptPlacement.Hidden);
        await setMode(WorkbookViewMode.Feed);
        expect(slots.feed?.active).toBe(true);
    });

    it('keeps the workbench next to the shell', async () => {
        const area = <div data-testid="area" />;
        await show(<Page workbookScripts={scripts()} connection={null} area={area} />);
        await setMode(WorkbookViewMode.Shell);
        expect(container.querySelector('[data-testid="area"]')).not.toBeNull();
        const visibility = (selector: string) => getComputedStyle(container.querySelector(selector)!).visibility;
        expect(visibility('[data-testid="workbench"]')).toBe('visible');
        expect(visibility('[data-workbook-bar]')).toBe('hidden');
        expect(visibility('#workbook-body')).toBe('hidden');
    });

    it('connects the prompt over the views with the feed', async () => {
        const workbookScripts = scripts();
        await show(<Page workbookScripts={workbookScripts} connection={null} />);
        expect(slots.prompt?.placement).toBe(WorkbookPromptPlacement.Feed);
        expect(slots.prompt?.workbookScripts).toBe(workbookScripts);
        // The feed keeps the height of the docked prompt free below its last script
        act(() => slots.prompt!.onHeight!(96));
        expect(slots.feed?.bottomInset).toBe(96);
        // The feed gets the prompt
        expect(slots.feed!.promptRef).toBe(slots.prompt!.handleRef);
    });

    it('shows the composer in the feed and shrinks it over the other views until a click on the bar', async () => {
        await show(<Page workbookScripts={scripts()} connection={null} />);
        expect(slots.prompt?.size).toBe(WorkbookPromptSize.Expanded);
        act(() => slots.prompt!.onSizeChange!(WorkbookPromptSize.Bar));
        expect(slots.prompt?.size).toBe(WorkbookPromptSize.Bar);
        // A switch of the view returns the composer to the default of the view
        await setMode(WorkbookViewMode.Dashboard);
        expect(slots.prompt).toMatchObject({ placement: WorkbookPromptPlacement.Overlay, size: WorkbookPromptSize.Bar });
        act(() => slots.prompt!.onSizeChange!(WorkbookPromptSize.Wobble));
        expect(slots.prompt?.size).toBe(WorkbookPromptSize.Wobble);
        act(() => slots.prompt!.onSizeChange!(WorkbookPromptSize.Expanded));
        expect(slots.prompt?.size).toBe(WorkbookPromptSize.Expanded);
        await setMode(WorkbookViewMode.Dataflow);
        expect(slots.prompt?.size).toBe(WorkbookPromptSize.Bar);
        await setMode(WorkbookViewMode.Feed);
        expect(slots.prompt?.size).toBe(WorkbookPromptSize.Expanded);
    });

    it('has the feed follow the agent until the user takes over the feed', async () => {
        await show(<Page workbookScripts={scripts()} connection={null} />);
        // The feed follows once the agent works on a question
        act(() => slots.prompt!.feed.follow(1, 'script'));
        expect(slots.feed?.shownScript).toBeNull();
        act(() => slots.prompt!.feed.followAgent());
        act(() => slots.prompt!.feed.follow(1, 'script'));
        expect(slots.feed?.shownScript).toEqual({ scriptKey: 1, align: 'script' });
        act(() => slots.prompt!.feed.follow(2, 'result'));
        expect(slots.feed?.shownScript).toEqual({ scriptKey: 2, align: 'result' });
        // The user scrolls the feed, the edits of the agent stay where they are
        act(() => slots.feed!.onShown!());
        act(() => slots.prompt!.feed.follow(1, 'script'));
        expect(slots.feed?.shownScript).toBeNull();
        // The next question follows the agent again, until the user shows a script
        act(() => slots.prompt!.feed.followAgent());
        act(() => slots.prompt!.feed.follow(1, 'script'));
        expect(slots.feed?.shownScript).toEqual({ scriptKey: 1, align: 'script' });
        act(() => slots.feed!.onShowScript!(3));
        act(() => slots.prompt!.feed.follow(1, 'script'));
        expect(slots.feed?.shownScript).toEqual({ scriptKey: 3, align: 'script' });
    });

    it('opens a script of another workbook in its feed', async () => {
        const other = '00000000-0000-4000-8000-000000000502';
        await show(<Page workbookScripts={scripts()} connection={null} />);
        await setMode(WorkbookViewMode.Dashboard);
        // The workbench selects the workbook, then the page switches to its feed
        act(() => {
            void captured.navigate(workbookPath(other));
            slots.workbench!.onOpenScript!(other, 7);
        });
        await waitForRender(() => expect(captured.pathname).toBe(workbookPath(other)));
        await settle();
        expect([captured.pathname, mode()]).toEqual([workbookPath(other), WorkbookViewMode.Feed]);
        expect(slots.feed?.shownScript).toEqual({ scriptKey: 7, align: 'script' });
    });

    it('shows a script that the prompt appended in the view that shows', async () => {
        await show(<Page workbookScripts={scripts()} connection={null} />);
        act(() => slots.prompt!.feed.appended(1));
        expect(slots.feed?.shownScript).toEqual({ scriptKey: 1, align: 'end' });
        act(() => slots.feed!.onShown!());
        expect(slots.feed?.shownScript).toBeNull();

        // The dashboard shows the script, the hidden feed scrolls to its end as well
        await setMode(WorkbookViewMode.Dashboard);
        expect(slots.dashboard?.shownScript).toBeNull();
        act(() => slots.prompt!.feed.appended(2));
        expect(slots.dashboard?.shownScript).toEqual({ scriptKey: 2, align: 'end' });
        expect(slots.feed?.shownScript).toEqual({ scriptKey: 2, align: 'end' });
        // The dashboard tells once it shows the script, the feed below it doesn't
        expect(slots.feed?.onShown).toBeUndefined();
        act(() => slots.dashboard!.onShown!());
        expect(slots.dashboard?.shownScript).toBeNull();

        // The dataflow keeps the prompt over its bottom free
        await setMode(WorkbookViewMode.Dataflow);
        act(() => slots.prompt!.onHeight!(180));
        expect(slots.dataflow?.bottomInset?.()).toBe(180);
        act(() => slots.prompt!.feed.appended(3));
        expect(slots.dataflow?.shownScript).toEqual({ scriptKey: 3, align: 'end' });
        act(() => slots.dataflow!.onShown!());
        // It doesn't follow the agent, only the feed does
        act(() => slots.prompt!.feed.followAgent());
        act(() => slots.prompt!.feed.follow(1, 'script'));
        expect(slots.dataflow?.shownScript).toBeNull();
        expect(slots.feed?.shownScript).toEqual({ scriptKey: 1, align: 'script' });

        // The console shows no appended script, the feed below it tells
        await setMode(WorkbookViewMode.Console);
        act(() => slots.prompt!.feed.appended(4));
        expect(slots.feed?.onShown).toBeDefined();
    });

    it('shows a script that the user picks in the log of the agent in the feed', async () => {
        await setMode(WorkbookViewMode.Dashboard);
        await show(<Page workbookScripts={scripts()} connection={null} />);
        // The prompt shrunk over the dashboard keeps the space of the docked prompt in the hidden feed
        act(() => slots.prompt!.onHeight!(40));
        expect(slots.feed?.bottomInset).toBe(0);
        const scriptKey = scripts().scriptKeys[0];
        act(() => slots.prompt!.feed.show(scriptKey));
        await expectMode(WorkbookViewMode.Feed);
        expect(slots.feed?.shownScript).toEqual({ scriptKey, align: 'script' });
        expect(scriptSelectionOf(captured.runtime).store.current.get(WORKBOOK)).toBe(scriptKey);
    });

    it('steps through the views with the arrow keys and the arrows beside the switch', async () => {
        await setMode(WorkbookViewMode.Dashboard);
        await show(<Page workbookScripts={scripts()} connection={null} />);
        const press = (key: string, target: EventTarget = document.body) => act(() => {
            target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        });
        press('ArrowRight');
        await expectMode(WorkbookViewMode.Dataflow);
        press('ArrowLeft');
        await expectMode(WorkbookViewMode.Dashboard);

        // Text and a key with a modifier keep their arrow keys
        const input = document.createElement('input');
        container.appendChild(input);
        press('ArrowLeft', input);
        act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true })); });
        await settle();
        expect(mode()).toBe(WorkbookViewMode.Dashboard);

        const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
        act(() => button('workbook-view-next').click());
        await expectMode(WorkbookViewMode.Dataflow);
        act(() => button('workbook-view-next').click());
        await expectMode(WorkbookViewMode.Console);
        // The console is the last view, nothing is right of it
        expect(button('workbook-view-next').disabled).toBe(true);
        act(() => button('workbook-view-previous').click());
        await expectMode(WorkbookViewMode.Dataflow);
        act(() => button('workbook-view-previous').click());
        await expectMode(WorkbookViewMode.Dashboard);
        act(() => button('workbook-view-previous').click());
        await expectMode(WorkbookViewMode.Feed);

        // The feed is the first view, nothing is left of it
        expect(button('workbook-view-previous').disabled).toBe(true);
        press('ArrowLeft');
        await settle();
        expect(mode()).toBe(WorkbookViewMode.Feed);
    });

    it('keeps the arrow keys for a card that the keyboard drags', async () => {
        await setMode(WorkbookViewMode.Dashboard);
        const onDragEnd = vi.fn();
        // A card of the dashboard with its drag handle, dragged by the keyboard sensor of dnd-kit
        const Card = () => {
            const draggable = useDraggable({ id: 1 });
            return (
                <div ref={draggable.setNodeRef}>
                    <button type="button" data-testid="drag-handle" {...draggable.listeners} {...draggable.attributes} />
                </div>
            );
        };
        const Dashboard = () => {
            const sensors = useSensors(useSensor(KeyboardSensor));
            return <DndContext sensors={sensors} onDragEnd={onDragEnd}><Card /></DndContext>;
        };
        await show(<Page workbookScripts={scripts()} connection={null} dashboard={() => <Dashboard />} />);
        const handle = container.querySelector<HTMLButtonElement>('[data-testid="drag-handle"]')!;
        const press = (key: string, code: string) => act(() => {
            handle.dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true }));
        });
        act(() => handle.focus());
        press(' ', 'Space');
        // The sensor listens to the keys of the drag after a timeout, a wait for a render waits for a later timer
        await waitForRender(() => expect(handle.getAttribute('aria-pressed')).toBe('true'));
        press('ArrowRight', 'ArrowRight');
        await settle();
        expect(mode()).toBe(WorkbookViewMode.Dashboard);
        press(' ', 'Space');
        await vi.waitFor(() => expect(onDragEnd).toHaveBeenCalledOnce());

        // Once the card is dropped, the arrow keys switch the views again
        press('ArrowRight', 'ArrowRight');
        await expectMode(WorkbookViewMode.Dataflow);
    });

    it('offers the Dashboard and the Dataflow after the Feed, the Console last', async () => {
        await show(<Page workbookScripts={scripts()} connection={null} />);
        const buttons = container.querySelectorAll<HTMLButtonElement>('[data-testid="workbook-view-switch"] button');
        expect([...buttons].map(viewLabel)).toEqual(['Feed', 'Dashboard', 'Dataflow', 'Console']);
        act(() => buttons[3]?.click());
        await expectMode(WorkbookViewMode.Console);
        act(() => buttons[2]?.click());
        await expectMode(WorkbookViewMode.Dataflow);
    });

    it('renders the Console beneath the view bar with the prompt over it, a workbook does not open in it', async () => {
        await setMode(WorkbookViewMode.Console);
        const workbookScripts = scripts();
        const modify = vi.fn();
        await show(<Page workbookScripts={workbookScripts} modifyWorkbookScripts={modify} connection={connection('main')} />);
        expect(container.querySelector('[data-testid="console"]')).not.toBeNull();
        expect(slots.console).toMatchObject({ workbookScripts, connection: connection('main') });
        expect(slots.feed?.active).toBe(false);
        expect(slots.prompt).toMatchObject({ placement: WorkbookPromptPlacement.Overlay, size: WorkbookPromptSize.Bar });
        const buttons = container.querySelectorAll<HTMLButtonElement>('[data-testid="workbook-view-switch"] button');
        expect(buttons[3]?.getAttribute('aria-current')).toBe('true');
        // The bookmark is disabled, the console is no default view
        const bookmark = container.querySelector<HTMLButtonElement>('[data-testid="workbook-view-default"]')!;
        expect(bookmark.disabled).toBe(true);
        expect(modify).not.toHaveBeenCalled();
    });

    it('renders the Dataflow beneath the view bar without activating the feed', async () => {
        await setMode(WorkbookViewMode.Dataflow);
        const workbookScripts = scripts();
        const modifyWorkbookScripts = vi.fn();
        await show(<Page workbookScripts={workbookScripts} modifyWorkbookScripts={modifyWorkbookScripts} connection={null} />);
        expect(container.querySelector('[data-testid="dataflow"]')).not.toBeNull();
        expect(slots.dataflow).toMatchObject({ workbookScripts, modifyWorkbookScripts });
        expect(slots.feed?.active).toBe(false);
        expect(slots.prompt?.placement).toBe(WorkbookPromptPlacement.Overlay);
        const buttons = container.querySelectorAll<HTMLButtonElement>('[data-testid="workbook-view-switch"] button');
        expect(buttons[2]?.getAttribute('aria-current')).toBe('true');
        // A connection overview covers the dataflow
        act(() => captured.setOverview({ workbookId: WORKBOOK, connectionId: 'lake' }));
        expect(container.querySelector('[data-testid="dataflow"]')).toBeNull();
    });
});
