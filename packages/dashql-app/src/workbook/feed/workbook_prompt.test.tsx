import * as React from 'react';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { fakeScript } from '@akohn/dashql-react/testing/fake_models';
import { ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import type { ModifyWorkbookScripts, ScriptDataMap, WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { QueryExecutionStatus, type QueryExecutionState } from '@akohn/dashql/platform/query/query_execution_state';
import type { EditorView } from '@codemirror/view';
import { WorkbookConnectionAttentionContext } from '../connections/workbook_connection_attention.js';
import { LoggerProvider } from '../../host/logger_provider.js';
import { WorkbookComposerVariant, type WorkbookComposerProps } from './workbook_composer.js';
import { WorkbookPrompt, WorkbookPromptPlacement, type WorkbookPromptDependencies, type WorkbookPromptFeed, type WorkbookPromptHandle } from './workbook_prompt.js';
import { WorkbookPromptSize } from '../status/workbook_status_bar.js';
import type { AgentConversation, AgentConversationArgs, AgentTurn } from '../../agent/agent_conversation.js';
import { ComposerMode, type AgentControls } from '../../agent/agent_provider.js';
import type { Runtime } from '@akohn/dashql/runtime';
import { FakeRuntime, fakeRuntime } from '@akohn/dashql-react/testing/fake_runtime';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

type Attention = NonNullable<React.ContextType<typeof WorkbookConnectionAttentionContext>>;

describe('Workbook prompt', () => {
    const catalog = {} as ReturnType<Runtime['catalog']>;
    const composerConnection = { connectionId: 'database', catalogId: 1, connectorType: ConnectorType.HYPER };
    const runtime = fakeRuntime({
        core: {} as Runtime['core'],
        catalog: () => catalog,
        flush: () => { },
        runScript: ((workbookId: string, scriptKey: number) => promptState.runScript(workbookId, scriptKey)) as unknown as Runtime['runScript'],
    }, (kind, id) => kind === 'script' ? promptState.next?.scripts[id as number] ?? promptState.scripts[id as number] ?? null
        : kind === 'query' ? promptState.query
            : kind === 'connection' && id === 'database' ? composerConnection : null);
    const promptState = {
        /// The scripts that the runtime holds, and the query of all of them
        scripts: {} as ScriptDataMap,
        query: null as QueryExecutionState | null,
        composerProps: null as WorkbookComposerProps | null,
        /// The props of the bar of Wobble, null while the prompt shows none
        barProps: null as React.ComponentProps<WorkbookPromptDependencies['WorkbookStatusBar']> | null,
        /// The bar that rendered the props last
        barOwner: null as object | null,
        runScript: vi.fn(),
        /// The workbook that the runtime holds after an action
        next: null as (WorkbookScripts & { scripts: ScriptDataMap }) | null,
        /// The conversation of the agent that the prompt gets, and what the prompt gave it
        conversation: null as AgentConversation | null,
        agent: null as AgentControls | null,
        conversationArgs: null as AgentConversationArgs | null,
        submit: vi.fn(),
        view: null as ReturnType<typeof fakeView> | null,
    };
    const promptDependencies: WorkbookPromptDependencies = {
        useAgentConversation: (args: AgentConversationArgs) => { promptState.conversationArgs = args; return promptState.conversation; },
        useAgentControls: () => promptState.agent,
        WorkbookComposer: (props: WorkbookComposerProps) => {
            promptState.composerProps = props;
            if (props.submitRef) props.submitRef.current = promptState.submit;
            const { setView } = props;
            // The composer reads the text, the focus and the dispatch of the view
            React.useEffect(() => setView?.(promptState.view as unknown as EditorView | null), [setView]);
            return <div data-testid="composer">{props.bar}</div>;
        },
        WorkbookStatusBar: (props) => {
            // A new composer mounts its bar before the old one unmounts, only the latest bar clears the props
            const owner = React.useRef({});
            promptState.barProps = props;
            promptState.barOwner = owner.current;
            React.useEffect(() => () => {
                if (promptState.barOwner === owner.current) promptState.barProps = null;
            }, []);
            return <div data-testid="workbook-status-bar" />;
        },
    };
    const onlineConn = {
        connectionId: 'database', connectionHealth: ConnectionHealth.ONLINE,
        connectorType: ConnectorType.HYPER, label: { name: 'Hyper', connector: 'Hyper', detail: 'Wasm', text: 'Hyper Wasm' },
        details: { setupParams: null, channel: null, connector: { kind: 'hyper' } },
    } as unknown as ConnectionState;

    /// A workbook of scripts on the connection `database`, with its scripts by key
    function workbook(fileNames: string[] = []): WorkbookScripts & { scripts: ScriptDataMap } {
        const scripts: ScriptDataMap = {};
        const scriptRefs: WorkbookScripts['scriptRefs'] = {};
        fileNames.forEach((fileName, i) => {
            scripts[i + 1] = fakeScript(i + 1, fileName);
            scriptRefs[fileName] = { scriptId: i + 1, fileName };
        });
        return {
            workbookId: 'workbook', name: null, workbookMetadata: {}, pendingConnectionId: 'database', nextScriptConnectionId: 'database',
            scriptKeys: fileNames.map((_, i) => i + 1), scriptConnections: fileNames.map(() => 'database'), connectionIds: ['database'],
            scripts, scriptRefs, scriptOrder: [...fileNames],
        } as unknown as WorkbookScripts & { scripts: ScriptDataMap };
    }
    const APPLIED = { ok: true, changed: true, error: null, id: null };

    /// The editor of the composer with its text and focus
    function fakeView(text: string, hasFocus = true) {
        return {
            hasFocus,
            state: { doc: { toString: () => text, length: text.length }, selection: { main: { head: text.length } } },
            coordsAtPos: () => null,
            dispatch: vi.fn(),
            focus: vi.fn(),
        };
    }

    /// The conversation of Claude Code with its questions
    function agentConversation(turns: AgentTurn[] = []): AgentConversation {
        return { workbookId: 'workbook', harness: 'claude', turns, onReset: vi.fn(), onShowScript: vi.fn(), onStop: vi.fn() };
    }
    /// A question that the agent works on
    const question = (turnId: number, status: string | null = 'Edit scripts/1_alpha.sql'): AgentTurn => ({
        turnId, question: 'how many rows', status, interrupted: false, error: null, note: null, files: [], steps: [], scripts: [],
    });

    let container: HTMLDivElement;
    let root: Root;
    let attention: Attention & { request: Mock<Attention['request']> };
    let feed: { [K in keyof WorkbookPromptFeed]: Mock<WorkbookPromptFeed[K]> };
    let handle: React.RefObject<WorkbookPromptHandle | null>;
    let onEvent: Mock<React.ComponentProps<typeof WorkbookPrompt>['onEvent']>;
    beforeEach(() => {
        promptState.scripts = {};
        promptState.query = null;
        promptState.composerProps = null;
        promptState.barProps = null;
        promptState.runScript.mockReset();
        promptState.submit.mockReset();
        promptState.conversation = null;
        promptState.agent = null;
        promptState.conversationArgs = null;
        promptState.next = null;
        promptState.view = fakeView('');
        attention = { active: false, request: vi.fn<Attention['request']>() };
        feed = { follow: vi.fn(), show: vi.fn(), followAgent: vi.fn(), appended: vi.fn() };
        handle = React.createRef<WorkbookPromptHandle>();
        onEvent = vi.fn();
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });
    afterEach(() => { act(() => root.unmount()); container.remove(); });

    function render(workbookScripts: WorkbookScripts & { scripts: ScriptDataMap }, modifyWorkbookScripts: ModifyWorkbookScripts = vi.fn(),
        conn: ConnectionState | null = onlineConn, placement = WorkbookPromptPlacement.Feed,
        size = placement === WorkbookPromptPlacement.Feed ? WorkbookPromptSize.Expanded : WorkbookPromptSize.Bar,
        onSizeChange?: (size: WorkbookPromptSize) => void) {
        act(() => root.render(<FakeRuntime runtime={runtime}><LoggerProvider>
            <WorkbookConnectionAttentionContext.Provider value={attention}>
                <WorkbookPrompt workbookScripts={workbookScripts} modifyWorkbookScripts={modifyWorkbookScripts} conn={conn}
                    scriptConnections={new Map(conn == null ? [] : [[conn.connectionId, conn]])} placement={placement} size={size} onSizeChange={onSizeChange} feed={feed} handleRef={handle}
                    attachingFiles={0} lastEvent={null} onEvent={onEvent}
                    dependencies={promptDependencies} />
            </WorkbookConnectionAttentionContext.Provider>
        </LoggerProvider></FakeRuntime>));
    }
    const pressCtrlE = () => {
        const event = new KeyboardEvent('keydown', { key: 'e', ctrlKey: true, bubbles: true, cancelable: true });
        const stopPropagation = vi.spyOn(event, 'stopPropagation');
        act(() => { document.body.dispatchEvent(event); });
        return { stopPropagation };
    };
    const greeting = () => container.querySelector('[data-testid="feed-landing-question"]');
    const layer = () => container.querySelector<HTMLElement>('[data-testid="workbook-prompt"]')!;

    it('greets an empty workbook with the hero composer', () => {
        render(workbook());
        expect(greeting()).not.toBeNull();
        expect(promptState.composerProps?.variant).toBe(WorkbookComposerVariant.Hero);
    });

    it('docks the composer below the scripts of a workbook', () => {
        render(workbook(['1_alpha.sql']));
        expect(greeting()).toBeNull();
        expect(promptState.composerProps?.variant).toBe(WorkbookComposerVariant.Docked);
    });

    it('shrinks the composer to the bar of Wobble over another view of the workbook', () => {
        render(workbook(), vi.fn(), onlineConn, WorkbookPromptPlacement.Overlay);
        // The empty workbook docks its composer under the other view, Wobble stays awake in the bar
        expect(layer().dataset.placement).toBe('overlay');
        expect(greeting()).toBeNull();
        expect(promptState.composerProps).toMatchObject({ variant: WorkbookComposerVariant.Docked, collapsed: true });
        expect(promptState.barProps).toMatchObject({ wobble: true, paused: false });

        render(workbook());
        expect(layer().dataset.placement).toBe('feed');
        expect(promptState.composerProps).toMatchObject({ variant: WorkbookComposerVariant.Hero, collapsed: false });

        // Behind an overview the prompt keeps its draft, Wobble rests
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Hidden);
        expect(layer().dataset.placement).toBe('hidden');
        expect(promptState.barProps).toMatchObject({ paused: true });
    });

    it('shows and hides the composer on a click on the bar of Wobble, in every view', async () => {
        const onSizeChange = vi.fn();
        // Over another view the composer grows out of the bar and takes the focus
        promptState.view = fakeView('', false);
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Overlay, WorkbookPromptSize.Bar, onSizeChange);
        expect(promptState.composerProps?.collapsed).toBe(true);
        expect(promptState.barProps?.prompt?.size).toBe(WorkbookPromptSize.Bar);
        act(() => promptState.barProps!.prompt!.onSize(WorkbookPromptSize.Expanded));
        expect(onSizeChange).toHaveBeenCalledExactlyOnceWith(WorkbookPromptSize.Expanded);
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Overlay, WorkbookPromptSize.Expanded, onSizeChange);
        expect(promptState.composerProps).toMatchObject({ variant: WorkbookComposerVariant.Docked, collapsed: false });
        expect(promptState.view.focus).toHaveBeenCalledOnce();

        // The composer over another view sends its draft on Ctrl+E like over the feed
        promptState.view.hasFocus = true;
        pressCtrlE();
        expect(promptState.submit).toHaveBeenCalledOnce();

        // Over the feed it shrinks into the bar, it keeps no focus to give
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Feed, WorkbookPromptSize.Expanded, onSizeChange);
        expect(promptState.barProps?.prompt?.size).toBe(WorkbookPromptSize.Expanded);
        act(() => promptState.barProps!.prompt!.onSize(WorkbookPromptSize.Bar));
        expect(onSizeChange).toHaveBeenLastCalledWith(WorkbookPromptSize.Bar);
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Feed, WorkbookPromptSize.Bar, onSizeChange);
        expect(promptState.composerProps?.collapsed).toBe(true);
        expect(promptState.view.focus).toHaveBeenCalledOnce();
        // A shrunk composer sends nothing on Ctrl+E, the key runs the selected script
        pressCtrlE();
        expect(promptState.submit).toHaveBeenCalledOnce();

        // Shrunk to Wobble, the composer is shrunk too and grows out with the focus
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Feed, WorkbookPromptSize.Wobble, onSizeChange);
        expect(layer().dataset.size).toBe('wobble');
        expect(promptState.composerProps?.collapsed).toBe(true);
        act(() => promptState.barProps!.prompt!.onSize(WorkbookPromptSize.Expanded));
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Feed, WorkbookPromptSize.Expanded, onSizeChange);
        expect(promptState.view.focus).toHaveBeenCalledTimes(2);

        // The greeting of an empty workbook always shows the composer, its bar takes no click
        render(workbook(), vi.fn(), onlineConn, WorkbookPromptPlacement.Feed, WorkbookPromptSize.Bar, onSizeChange);
        expect(promptState.composerProps).toMatchObject({ variant: WorkbookComposerVariant.Hero, collapsed: false });
        expect(promptState.barProps?.prompt).toBeUndefined();
    });

    it('appends a sent draft as a script, runs it and has the feed show it', async () => {
        const next = workbook(['1_alpha.sql']);
        promptState.next = next;
        const modify = vi.fn(() => ({ ...APPLIED, id: 1 }));
        render(workbook(), modify);
        await act(async () => promptState.composerProps!.onSend('select 1'));
        expect(modify).toHaveBeenCalledExactlyOnceWith({ kind: 'createScript', value: expect.objectContaining({ text: 'select 1' }) });
        expect(feed.appended).toHaveBeenCalledExactlyOnceWith(1);
        await vi.waitFor(() => expect(promptState.runScript).toHaveBeenCalledOnce());
        expect(promptState.runScript).toHaveBeenCalledExactlyOnceWith(next.workbookId, next.scripts[1].scriptKey);
        expect(attention.request).not.toHaveBeenCalled();
    });

    it('keeps the composer draft while the connection of the next script is not connected', () => {
        render(workbook());
        expect(promptState.composerProps?.offline).toBe(false);
        render(workbook(), vi.fn(), { ...onlineConn, connectionHealth: ConnectionHealth.NOT_STARTED });
        expect(promptState.composerProps?.offline).toBe(true);
    });

    it('only creates the script without a healthy connection', async () => {
        promptState.next = workbook(['1_alpha.sql']);
        const modify = vi.fn(() => ({ ...APPLIED, id: 1 }));
        render(workbook(), modify, null);
        await act(async () => promptState.composerProps!.onSend('select 1'));
        expect(modify).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(attention.request).toHaveBeenCalledExactlyOnceWith());
        expect(promptState.runScript).not.toHaveBeenCalled();
    });

    it('sends the draft on Ctrl+E only while the composer has focus', () => {
        promptState.view = fakeView('select 2', false);
        render(workbook(['1_alpha.sql']));
        // The key goes on to the commands of the workbook
        expect(pressCtrlE().stopPropagation).not.toHaveBeenCalled();
        expect(promptState.submit).not.toHaveBeenCalled();

        promptState.view!.hasFocus = true;
        expect(pressCtrlE().stopPropagation).toHaveBeenCalledOnce();
        expect(promptState.submit).toHaveBeenCalledOnce();
    });

    it('gives the feed the editor of the composer and the mentions of its scripts', () => {
        render(workbook(['1_alpha.sql']));
        expect(handle.current?.view).toBe(promptState.view);
        const target = vi.fn();
        promptState.composerProps!.targetScriptRef!.current = target;
        handle.current!.mention('alpha');
        expect(target).toHaveBeenCalledExactlyOnceWith('alpha');
    });

    it('renames the references of the draft when a script of the workbook gets another name', () => {
        render(workbook(['1_alpha.sql', '2_beta.sql']));
        const rename = vi.fn();
        promptState.composerProps!.renameScriptRef!.current = rename;
        // A rename anywhere, e.g. in the workbench or by the agent, gives the key another file name
        render(workbook(['1_alpha.sql', 'revenue.sql']));
        expect(rename).toHaveBeenCalledExactlyOnceWith('2_beta', 'revenue');
        // A new order or a new script renames nothing
        render({ ...workbook(['1_alpha.sql', 'revenue.sql']), scriptKeys: [2, 1], scriptOrder: ['revenue.sql', '1_alpha.sql'] });
        render(workbook(['1_alpha.sql', 'revenue.sql', '3_gamma.sql']));
        expect(rename).toHaveBeenCalledOnce();
    });

    it('passes the conversation of the agent to the bar and closes the greeting', async () => {
        render(workbook());
        expect(promptState.barProps).toMatchObject({ workbookId: 'workbook', variant: 'prompt', conversation: null });
        expect(promptState.composerProps?.conversation).toBeNull();

        // An empty workbook greets until the agent works on a question, then the composer docks
        promptState.conversation = agentConversation();
        render(workbook());
        expect(greeting()).not.toBeNull();
        expect(promptState.composerProps?.conversation).toBe(promptState.conversation);
        promptState.conversation = agentConversation([question(1)]);
        render(workbook());
        expect(greeting()).toBeNull();
        expect(promptState.composerProps?.variant).toBe(WorkbookComposerVariant.Docked);
        expect(promptState.composerProps?.agentActivity).toBe('thinking');
        expect(promptState.barProps?.conversation).toBe(promptState.conversation);
    });

    it('hands the status of the workbook to the bar and tells what ends', () => {
        promptState.conversation = agentConversation([question(1)]);
        render(workbook(['1_alpha.sql']));
        expect(promptState.barProps?.status).toMatchObject({ detail: 'thinking', busy: true });
        const offline = { ...onlineConn, connectionHealth: ConnectionHealth.FAILED };
        promptState.conversation = agentConversation([question(1, null)]);
        render(workbook(['1_alpha.sql']), vi.fn(), offline);
        expect(promptState.barProps?.status).toMatchObject({ detail: 'the connection failed', busy: false });
        // The states of the first render are the baseline
        expect(onEvent.mock.calls.map(([workbookId, event]) => [workbookId, event.source])).toEqual([['workbook', 'connection'], ['workbook', 'agent']]);
        // Another workbook has a baseline of its own
        promptState.conversation = null;
        render({ ...workbook(['1_alpha.sql']), workbookId: 'other' });
        expect(onEvent).toHaveBeenCalledTimes(2);
        expect(promptState.barProps?.status).toBeNull();
    });

    it('tells the latest query of a script and how it ended', () => {
        const scripts = workbook(['1_alpha.sql']);
        promptState.scripts = { 1: { ...scripts.scripts[1], latestQueryId: 7 } };
        const queryWith = (status: QueryExecutionStatus) => ({
            status, metrics: { queryDurationMs: 12, streamMetrics: { totalRowsReceived: 1 } }, error: null,
        }) as unknown as QueryExecutionState;
        promptState.query = queryWith(QueryExecutionStatus.RUNNING);
        render(scripts);
        expect(promptState.barProps?.status).toMatchObject({ text: 'Running 1_alpha', busy: true });
        promptState.query = queryWith(QueryExecutionStatus.SUCCEEDED);
        render(scripts);
        expect(promptState.barProps?.status).toBeNull();
        expect(onEvent).toHaveBeenCalledExactlyOnceWith('workbook', expect.objectContaining({ text: '1_alpha ran', scriptKey: 1 }));
        // The same query again ends nothing
        promptState.query = queryWith(QueryExecutionStatus.SUCCEEDED);
        render(scripts);
        expect(onEvent).toHaveBeenCalledOnce();
    });

    it('has the feed follow the agent for every new question and show the scripts the user picks', () => {
        promptState.conversation = agentConversation([question(1)]);
        render(workbook(['1_alpha.sql']));
        expect(feed.followAgent).toHaveBeenCalledOnce();
        render(workbook(['1_alpha.sql']));
        expect(feed.followAgent).toHaveBeenCalledOnce();
        promptState.conversation = agentConversation([question(1, null), question(2)]);
        render(workbook(['1_alpha.sql']));
        expect(feed.followAgent).toHaveBeenCalledTimes(2);

        // The conversation follows and shows the scripts in the feed
        expect(promptState.conversationArgs).toMatchObject({ followScript: feed.follow, showScript: feed.show });
    });

    it('greets an empty workbook again once the prompt switches back to SQL', () => {
        promptState.conversation = agentConversation([question(1, null)]);
        promptState.agent = { mode: ComposerMode.Ai } as AgentControls;
        render(workbook());
        expect(greeting()).toBeNull();
        expect(promptState.composerProps?.variant).toBe(WorkbookComposerVariant.Docked);

        // The bar still shows the questions
        promptState.agent = { mode: ComposerMode.Sql } as AgentControls;
        render(workbook());
        expect(greeting()).not.toBeNull();
        expect(promptState.composerProps?.variant).toBe(WorkbookComposerVariant.Hero);
        expect(promptState.barProps?.conversation).toBe(promptState.conversation);
    });

    it('shows the conversation above the editor until the user hides it, a new question shows it again', async () => {
        const setMode = vi.fn();
        promptState.agent = { mode: ComposerMode.Ai, setMode } as unknown as AgentControls;
        const onSizeChange = vi.fn();
        promptState.conversation = agentConversation([question(1, null)]);
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Feed, WorkbookPromptSize.Expanded, onSizeChange);
        const conversation = () => promptState.composerProps?.conversationPanel as React.ReactElement<{ conversation: AgentConversation; onHide: () => void }> | undefined;
        expect(conversation()?.props.conversation).toBe(promptState.conversation);
        act(() => conversation()!.props.onHide());
        expect(conversation()).toBeUndefined();
        // The agent at the right end of the bar shows it again, in AI
        act(() => promptState.barProps!.onShowAgent!());
        expect(setMode).toHaveBeenCalledWith(ComposerMode.Ai);
        expect(conversation()).toBeDefined();
        expect(onSizeChange).not.toHaveBeenCalled();
        act(() => conversation()!.props.onHide());
        promptState.conversation = agentConversation([question(1, null), question(2)]);
        expect(conversation()).toBeUndefined();
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Feed, WorkbookPromptSize.Expanded, onSizeChange);
        // The effect of the new question shows it, its update renders after the scope of act
        await waitForRender(() => expect(conversation()?.props.conversation).toBe(promptState.conversation));
    });

    it('keeps the conversation hidden and the feed where the user left it when the view switches', async () => {
        promptState.agent = { mode: ComposerMode.Ai, setMode: vi.fn() } as unknown as AgentControls;
        promptState.conversation = agentConversation([question(1)]);
        render(workbook(['1_alpha.sql']));
        const followed = feed.followAgent;
        expect(followed).toHaveBeenCalledOnce();
        const conversation = () => promptState.composerProps?.conversationPanel as React.ReactElement<{ onHide: () => void }> | undefined;
        act(() => conversation()!.props.onHide());
        // The page passes another feed with every view
        feed = { follow: vi.fn(), show: vi.fn(), followAgent: vi.fn(), appended: vi.fn() };
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Overlay, WorkbookPromptSize.Expanded);
        // The update of an effect shows with the next render
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Overlay, WorkbookPromptSize.Expanded);
        expect(conversation()).toBeUndefined();
        expect(followed).toHaveBeenCalledOnce();
        expect(feed.followAgent).not.toHaveBeenCalled();
        // The next question follows the agent in the feed of the view
        promptState.conversation = agentConversation([question(1, null), question(2)]);
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Overlay, WorkbookPromptSize.Expanded);
        await waitForRender(() => expect(conversation()).toBeDefined());
        expect(feed.followAgent).toHaveBeenCalledOnce();
    });

    it('grows the prompt out of the bar to show the conversation', () => {
        promptState.agent = { mode: ComposerMode.Sql, setMode: vi.fn() } as unknown as AgentControls;
        promptState.conversation = agentConversation([question(1, null)]);
        const onSizeChange = vi.fn();
        render(workbook(['1_alpha.sql']), vi.fn(), onlineConn, WorkbookPromptPlacement.Feed, WorkbookPromptSize.Bar, onSizeChange);
        act(() => promptState.barProps!.onShowAgent!());
        expect(onSizeChange).toHaveBeenCalledExactlyOnceWith(WorkbookPromptSize.Expanded);
    });

        it('asks the agent with the dialect of the next script and the names of the scripts', () => {
        const ask = vi.fn();
        promptState.agent = { mode: ComposerMode.Ai, ask } as unknown as AgentControls;
        render(workbook(['1_alpha.sql']));
        promptState.composerProps!.onAsk!('how many rows has :1_alpha');
        expect(ask).toHaveBeenCalledExactlyOnceWith({
            workbookId: 'workbook',
            question: 'how many rows has :1_alpha',
            dialect: expect.stringContaining('Hyper'),
            scriptNames: ['1_alpha'],
        });
    });
});
