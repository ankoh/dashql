import * as React from 'react';

import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import type { WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { useRuntime } from '@akohn/dashql-react/hooks';

import { Store } from '../utils/store.js';
import { useLogger } from '../host/logger_provider.js';
import { useWorkbookResults } from '../storage/workbook_results_provider.js';
import { AGENT_HARNESSES, agentConversationOf, isAgentWorking, type AgentConversation, type AgentConversationArgs } from './agent_conversation.js';
import { createAgentConversationState, parseAgentConversation, reduceAgentEvent, type AgentConversationEvent, type AgentConversationState } from './agent_conversation_state.js';
import { isAgentConnectionAllowed, type AgentConnectionChoices } from './agent_connections.js';
import type { AgentFollowTarget, AgentToolPage } from './tools/agent_tool.js';
import { runAgentStep } from './tools/agent_tools.js';
import { buildAgentPrompt } from './agent_prompt.js';
import { collectReferencedScripts } from './agent_script_references.js';

const LOG_CTX = 'agent';
/// How long the page waits after a change of a conversation before it saves it, the changes of a step come in bursts
const SAVE_DELAY_MS = 300;

/// What the prompt of a workbook takes: SQL that runs, or a question for the agent
export enum ComposerMode {
    Sql = 'sql',
    Ai = 'ai',
}

/// The harnesses that the desktop app runs
export type AgentHarness = DashQLAgentHarness;

/// The key of the mode of the prompt and the harness in the storage of the window
const TAB_PROMPT_KEY = 'dashql.agent_prompt';
/// The key of the connections that the user ticked or unticked for the agent
const TAB_AGENT_CONNECTIONS_KEY = 'dashql.agent_connections';

/// The value of a key in the storage of the window, null without storage or with a broken entry
function readTabJson(key: string): unknown {
    try {
        return JSON.parse(globalThis.sessionStorage?.getItem(key) ?? 'null');
    } catch {
        return null;
    }
}

/// Keep a value under a key in the storage of the window, without storage a reload forgets it
function writeTabJson(key: string, value: unknown): void {
    try {
        globalThis.sessionStorage?.setItem(key, JSON.stringify(value));
    } catch {
        // Without storage, a reload forgets the value
    }
}

/// The mode of the prompt and the harness, as the window left them before a reload
function readTabPrompt(): { mode: ComposerMode; harness: AgentHarness } {
    const stored = readTabJson(TAB_PROMPT_KEY) as { mode?: unknown; harness?: unknown } | null;
    const harness = AGENT_HARNESSES.find(h => h.id === stored?.harness)?.id ?? 'claude';
    return { mode: stored?.mode === ComposerMode.Ai ? ComposerMode.Ai : ComposerMode.Sql, harness };
}

/// The connections that the user ticked or unticked for the agent before a reload
function readTabChoices(): AgentConnectionChoices {
    const stored = readTabJson(TAB_AGENT_CONNECTIONS_KEY);
    if (typeof stored !== 'object' || stored == null) return new Map();
    return new Map(Object.entries(stored).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'));
}

/// A question for the agent
export interface AgentQuestionRequest {
    workbookId: string;
    question: string;
    /// The SQL dialect of the connection of the next script
    dialect: string;
    /// The display names of the scripts of the workbook, the question may reference them
    scriptNames: readonly string[];
}

/// The agent of the prompt: the mode of the prompt, the harness and the connections that the agent may use. Only the
/// desktop app runs agents, the web app tells the user to switch to it.
export interface AgentControls {
    /// Does the app run agents? Only the desktop app does.
    available: boolean;
    mode: ComposerMode;
    setMode: (mode: ComposerMode) => void;
    harness: AgentHarness;
    setHarness: (harness: AgentHarness) => void;
    /// The harnesses and whether the machine has them, empty until the desktop app told
    harnesses: { id: AgentHarness; available: boolean }[];
    /// May the agent use a connection on a workbook? The connections of the workbook and the embedded Hyper until the
    /// user ticks or unticks one
    isConnectionAllowed: (workbook: WorkbookScripts, connectionId: string) => boolean;
    /// Allow or forbid a connection for the agent, on every workbook
    toggleConnection: (workbook: WorkbookScripts, connectionId: string) => void;
    /// Ask the agent a question on a workbook
    ask: (request: AgentQuestionRequest) => void;
    /// Stop the question that runs on a workbook
    stop: (workbookId: string) => void;
    /// Start a new conversation on a workbook: stop its question, forget its questions and the sessions of the harnesses
    reset: (workbookId: string) => void;
}

/// The conversations of the workbooks by workbook id
type Conversations = ReadonlyMap<string, AgentConversationState>;

/// What the page shows of a workbook: the feed follows the agent through it
interface ShownWorkbook {
    follow: (scriptKey: number, target: AgentFollowTarget) => void;
}

interface AgentContext {
    controls: AgentControls;
    conversations: Store<Conversations>;
    /// Register the feed of a shown workbook, returns the unregister
    show: (workbookId: string, shown: ShownWorkbook) => () => void;
}

const AGENT_CTX = React.createContext<AgentContext | null>(null);

/// The bridge of the desktop app to its agents, null in the web app
function agentBridge(): DashQLAgentBridge | null {
    return globalThis.dashqlHost?.agent ?? null;
}

/// Runs the agents of the desktop app: a question goes to a harness of the machine that the main process runs, its
/// events come back into the conversation of the workbook, and the `dashql` commands of the agent come in as calls that
/// the page answers on the live workbook (docs/design/agent_integration.md). The web app has no agents.
export const AgentProvider: React.FC<React.PropsWithChildren<{ bridge?: DashQLAgentBridge | null }>> = (props) => {
    const logger = useLogger();
    const runtime = useRuntime();
    const results = useWorkbookResults();
    const bridge = props.bridge !== undefined ? props.bridge : agentBridge();
    const [conversations] = React.useState(() => new Store<Conversations>(new Map()));
    const [prompt, setPrompt] = React.useState(readTabPrompt);
    const updatePrompt = React.useCallback((change: Partial<{ mode: ComposerMode; harness: AgentHarness }>) => {
        setPrompt(prev => {
            const next = { ...prev, ...change };
            if (next.mode === prev.mode && next.harness === prev.harness) return prev;
            writeTabJson(TAB_PROMPT_KEY, next);
            return next;
        });
    }, []);
    const reduce = React.useCallback((workbookId: string, event: AgentConversationEvent) => {
        conversations.update(prev => {
            const next = new Map(prev);
            next.set(workbookId, reduceAgentEvent(prev.get(workbookId) ?? createAgentConversationState(), event));
            return next;
        });
    }, [conversations]);

    // The desktop app keeps the conversation of a workbook in its folder: the page reads it when it first shows the
    // workbook and saves every change, a reload shows the conversation that the next question resumes
    const conversationReads = React.useRef(new Map<string, Promise<void>>());
    const savedConversations = React.useRef(new Map<string, AgentConversationState>());
    const saveTimers = React.useRef(new Map<string, ReturnType<typeof setTimeout>>());
    const readConversation = React.useCallback((workbookId: string) => {
        if (bridge == null || conversationReads.current.has(workbookId)) return;
        conversationReads.current.set(workbookId, bridge.readConversation(workbookId).then(value => {
            const read = parseAgentConversation(value);
            if (read == null || read.turns.length === 0) return;
            savedConversations.current.set(workbookId, read);
            // A question that started before the read keeps the conversation that the page shows
            conversations.update(prev => prev.has(workbookId) ? prev : new Map(prev).set(workbookId, read));
        }).catch(error => logger.warn('Cannot read the conversation of the agent', { workbookId, error: stringifyError(error) }, LOG_CTX)));
    }, [bridge, conversations, logger]);
    React.useEffect(() => {
        if (bridge == null) return;
        const timers = saveTimers.current;
        const save = (workbookId: string) => {
            timers.delete(workbookId);
            const state = conversations.current.get(workbookId);
            if (state == null || state === savedConversations.current.get(workbookId) || state.turns.length === 0) return;
            savedConversations.current.set(workbookId, state);
            bridge.writeConversation(workbookId, state)
                .catch(error => logger.warn('Cannot save the conversation of the agent', { workbookId, error: stringifyError(error) }, LOG_CTX));
        };
        const off = conversations.subscribe(() => {
            for (const [workbookId, state] of conversations.current) {
                // A conversation is saved once the page read the saved one, it would replace it else
                const read = conversationReads.current.get(workbookId);
                if (read == null || state === savedConversations.current.get(workbookId) || timers.has(workbookId)) continue;
                timers.set(workbookId, setTimeout(() => void read.then(() => save(workbookId)), SAVE_DELAY_MS));
            }
        });
        return () => {
            off();
            for (const [workbookId, timer] of timers) {
                clearTimeout(timer);
                save(workbookId);
            }
        };
    }, [bridge, conversations, logger]);

    // The harnesses of the machine
    const [harnesses, setHarnesses] = React.useState<AgentControls['harnesses']>([]);
    React.useEffect(() => {
        if (bridge == null) return;
        let cancelled = false;
        bridge.info().then(info => {
            if (!cancelled) setHarnesses(info.harnesses);
        }).catch(error => logger.warn('Cannot find the harnesses of the agent', { error: stringifyError(error) }, LOG_CTX));
        return () => { cancelled = true; };
    }, [bridge, logger]);

    // The workbooks that the page shows, the feed of each follows the agent
    const shown = React.useRef(new Map<string, ShownWorkbook[]>());
    const show = React.useCallback((workbookId: string, entry: ShownWorkbook) => {
        readConversation(workbookId);
        shown.current.set(workbookId, [...(shown.current.get(workbookId) ?? []), entry]);
        return () => {
            const rest = (shown.current.get(workbookId) ?? []).filter(other => other !== entry);
            if (rest.length > 0) shown.current.set(workbookId, rest);
            else shown.current.delete(workbookId);
        };
    }, [readConversation]);

    // The connections that the agent may use on a workbook, what the user ticked or the defaults of the workbook
    const [choices, setChoices] = React.useState<AgentConnectionChoices>(readTabChoices);
    const allowedBy = React.useCallback((choices: AgentConnectionChoices, workbook: WorkbookScripts, connectionId: string) =>
        isAgentConnectionAllowed(connectionId, choices, workbook.connectionIds, runtime.store.get('connection', connectionId)?.embedded === true), [runtime]);
    const isConnectionAllowed = React.useCallback(
        (workbook: WorkbookScripts, connectionId: string) => allowedBy(choices, workbook, connectionId),
        [allowedBy, choices],
    );
    const isConnectionAllowedRef = React.useRef(isConnectionAllowed);
    isConnectionAllowedRef.current = isConnectionAllowed;
    const toggleConnection = React.useCallback((workbook: WorkbookScripts, connectionId: string) => {
        setChoices(prev => {
            const next = new Map(prev).set(connectionId, !allowedBy(prev, workbook, connectionId));
            writeTabJson(TAB_AGENT_CONNECTIONS_KEY, Object.fromEntries(next));
            return next;
        });
    }, [allowedBy]);

    // The events of the turns and the calls of the `dashql` commands of the agents
    React.useEffect(() => {
        if (bridge == null) return;
        const page: AgentToolPage = {
            runtime,
            results,
            isConnectionAllowed: (workbook, connectionId) => isConnectionAllowedRef.current(workbook, connectionId),
            writeFile: (workbookId, kind, name, data) => bridge.writeFile({ workbookId, kind, name, data }),
            onEdited: (workbookId, fileName) => reduce(workbookId, { event: 'Edited', files: [fileName] }),
            onFollow: (workbookId, scriptKey, target) => {
                for (const entry of shown.current.get(workbookId) ?? []) entry.follow(scriptKey, target);
            },
            logger,
        };
        const calls = new Map<number, AbortController>();
        const offEvent = bridge.onEvent(({ workbookId, event }) => reduce(workbookId, event));
        const offCall = bridge.onCall(call => {
            const controller = new AbortController();
            calls.set(call.callId, controller);
            const reply = {
                out: (text: string) => bridge.reply({ callId: call.callId, out: text }),
                err: (text: string) => bridge.reply({ callId: call.callId, err: text }),
            };
            // The call is a step of the turn, the page tells it better than the shell command that ran it
            void runAgentStep(page, call, `call:${call.callId}`, reply, controller.signal, event => reduce(call.workbookId, event)).then(exit => {
                calls.delete(call.callId);
                bridge.reply({ callId: call.callId, exit });
            });
        });
        const offCancel = bridge.onCallCancel(callId => calls.get(callId)?.abort());
        return () => {
            offEvent();
            offCall();
            offCancel();
            for (const controller of calls.values()) controller.abort();
        };
    }, [bridge, runtime, results, reduce, logger]);

    const ask = React.useCallback((request: AgentQuestionRequest) => {
        const { workbookId, question } = request;
        const harness = prompt.harness;
        // One question at a time: the page opens the turn itself, a second Ask before the harness started is no question
        if (bridge == null || isAgentWorking(conversations.current.get(workbookId))) return;
        reduce(workbookId, { event: 'Asked', question, harness });
        const agentPrompt = buildAgentPrompt({
            question,
            dialect: request.dialect,
            referencedScripts: collectReferencedScripts(request.scriptNames, question),
        });
        logger.info('Asking the agent', { workbookId, harness }, LOG_CTX);
        bridge.ask({ workbookId, harness, prompt: agentPrompt }).catch(error => {
            // The main process tells no Stop of a question that it did not start
            reduce(workbookId, { event: 'Stop', error: error instanceof Error ? error.message : stringifyError(error) });
        });
    }, [bridge, prompt.harness, logger, reduce, conversations]);
    const stop = React.useCallback((workbookId: string) => {
        bridge?.stop(workbookId).catch(error => logger.warn('Cannot stop the agent', { workbookId, error: stringifyError(error) }, LOG_CTX));
    }, [bridge, logger]);
    // The page drops its copy of the conversation of a workbook: the shown one, the saved one and a save that waits
    const forget = React.useCallback((workbookId: string) => {
        clearTimeout(saveTimers.current.get(workbookId));
        saveTimers.current.delete(workbookId);
        savedConversations.current.delete(workbookId);
        conversations.update(prev => {
            if (!prev.has(workbookId)) return prev;
            const next = new Map(prev);
            next.delete(workbookId);
            return next;
        });
    }, [conversations]);
    const reset = React.useCallback((workbookId: string) => {
        if (bridge == null) return;
        logger.info('Starting a new conversation of the agent', { workbookId }, LOG_CTX);
        // The page forgets the conversation at once, the Stop of a question that ran ends no turn then
        forget(workbookId);
        bridge.forget(workbookId)
            .then(() => forget(workbookId))
            .catch(error => logger.warn('Cannot forget the conversation of the agent', { workbookId, error: stringifyError(error) }, LOG_CTX));
    }, [bridge, forget, logger]);

    // A workbook that the user deleted takes its conversations along: one that was in the list and left it. A
    // conversation of a workbook that the list never had stays, its turn as well
    React.useEffect(() => {
        if (bridge == null) return;
        let listed = new Set(runtime.store.get('workbookList', 'root')?.workbooks.map(workbook => workbook.workbookId));
        return runtime.store.subscribe('workbookList', 'root', () => {
            const list = runtime.store.get('workbookList', 'root');
            if (list == null) return;
            const ids = new Set(list.workbooks.map(workbook => workbook.workbookId));
            const deleted = [...listed].filter(workbookId => !ids.has(workbookId));
            listed = ids;
            for (const workbookId of deleted) {
                if (!conversations.current.has(workbookId)) continue;
                // A workbook with the same id reads its conversation again
                conversationReads.current.delete(workbookId);
                forget(workbookId);
                void bridge.forget(workbookId).catch(() => { });
            }
        });
    }, [bridge, runtime, conversations, forget]);

    const controls = React.useMemo<AgentControls>(() => ({
        available: bridge != null,
        mode: prompt.mode,
        setMode: mode => updatePrompt({ mode }),
        harness: prompt.harness,
        setHarness: harness => updatePrompt({ harness }),
        harnesses,
        isConnectionAllowed,
        toggleConnection,
        ask,
        stop,
        reset,
    }), [bridge, prompt, updatePrompt, harnesses, isConnectionAllowed, toggleConnection, ask, stop, reset]);
    const value = React.useMemo<AgentContext>(() => ({ controls, conversations, show }), [controls, conversations, show]);
    return (
        <AGENT_CTX.Provider value={value}>
            <AgentDocumentTitle />
            {props.children}
        </AGENT_CTX.Provider>
    );
};

const NO_SUBSCRIPTION = () => () => { };
const NO_CONVERSATIONS: Conversations = new Map();

/// The conversations of the workbooks
function useConversations(): Conversations {
    const store = React.useContext(AGENT_CTX)?.conversations ?? null;
    return React.useSyncExternalStore(store?.subscribe ?? NO_SUBSCRIPTION, () => store?.current ?? NO_CONVERSATIONS);
}

/// Marks the title of the window while an agent works
const AgentDocumentTitle: React.FC = () => {
    const conversations = useConversations();
    const working = [...conversations.values()].some(isAgentWorking);
    React.useEffect(() => {
        if (!working) return;
        document.title = '● DashQL';
        return () => { document.title = 'DashQL'; };
    }, [working]);
    return null;
};

/// The agent of the prompt, null outside of the provider
export function useAgentControls(): AgentControls | null {
    return React.useContext(AGENT_CTX)?.controls ?? null;
}

/// Does the agent work on a workbook? The editors of its scripts are read-only while it does.
export function useAgentHasControl(workbookId: string | null): boolean {
    const conversations = useConversations();
    return workbookId != null && isAgentWorking(conversations.get(workbookId));
}

/// The conversation of the agent on a workbook for its prompt, null before the first question. The commands of the
/// agent follow it in the feed to the scripts that they edit and run.
export function useAgentConversation(args: AgentConversationArgs): AgentConversation | null {
    const context = React.useContext(AGENT_CTX);
    const conversations = useConversations();
    const workbookId = args.workbookScripts.workbookId;
    const { followScript, showScript } = args;
    // The feed of the workbook follows the agent
    const followRef = React.useRef(followScript);
    followRef.current = followScript;
    // Shown once per workbook: the effect follows show, which stays, and not the whole context
    const show = context?.show;
    React.useEffect(() => show?.(workbookId, { follow: (scriptKey, target) => followRef.current(scriptKey, target) }), [show, workbookId]);
    const state = conversations.get(workbookId) ?? null;
    const stop = context?.controls.stop;
    const reset = context?.controls.reset;
    const handlers = React.useMemo(() => ({
        onReset: () => reset?.(workbookId),
        onShowScript: showScript,
        onStop: () => stop?.(workbookId),
    }), [workbookId, showScript, stop, reset]);
    return React.useMemo(
        () => state == null || state.turns.length === 0 ? null : agentConversationOf(workbookId, state, args.workbookScripts, handlers),
        [workbookId, state, args.workbookScripts, handlers],
    );
}

