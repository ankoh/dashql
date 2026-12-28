import * as React from 'react';

import { WorkbookStatusBar, WorkbookStatusBarVariant } from '../../workbook/status/workbook_status_bar.js';
import { WORKBOOK_STATUS_LOG_TARGET, type WorkbookEvent } from '../../workbook/status/workbook_events.js';
import { workbookStatus, type WorkbookStatus } from '../../workbook/status/workbook_status.js';
import { LogLevel, type LogRecord } from '@akohn/dashql/platform/logger/log_buffer';
import { useLogger } from '../../host/logger_provider.js';
import { agentActivity, type AgentConversation, type AgentTurn } from '../../agent/agent_conversation.js';
import { AgentPromptPanel } from '../../agent/agent_prompt_panel.js';
import { ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { SegmentedControl, SegmentedControlSize } from '@akohn/dashql-react/components/segmented_control';
import { PaperAirplaneIcon } from '@akohn/dashql-react/components/symbol_icon';
import * as composerStyles from '../../workbook/feed/workbook_composer.module.css';
import * as styles from './wobble_bar_page.module.css';

const SURFACES = ['light', 'dark'] as const;
const WORKBOOK_ID = 'demo';

/// The conversation of Claude Code as the prompt hands it to the bar
function fakeConversation(turns: AgentTurn[]): AgentConversation {
    return {
        workbookId: WORKBOOK_ID,
        harness: 'claude',
        turns,
        onReset: () => { },
        onShowScript: () => { },
        onStop: () => { },
    };
}

const SCRIPTS = [{ scriptKey: 2, scriptName: '2_region_growth' }];
/// The time of the page, the steps started before it
const NOW = Date.now();
const STEPS = [
    { kind: 'tool' as const, label: 'List the scripts', toolUseId: null, startedAt: NOW - 14_000, endedAt: NOW - 13_800, failed: false },
    { kind: 'text' as const, label: 'I compare the revenue of the last two quarters per region.', toolUseId: null, startedAt: NOW - 12_000, endedAt: NOW - 12_000, failed: false },
    { kind: 'tool' as const, label: 'Write 2_region_growth', toolUseId: null, startedAt: NOW - 8_000, endedAt: NOW - 7_400, failed: false },
    { kind: 'tool' as const, label: 'Run 2_region_growth', toolUseId: null, startedAt: NOW - 6_000, endedAt: null, failed: false },
];
const WORKING: AgentTurn = {
    turnId: 1,
    question: 'Which regions grew the most last quarter?',
    status: 'Run 2_region_growth',
    interrupted: false,
    error: null,
    note: null,
    files: [],
    steps: STEPS,
    scripts: SCRIPTS,
};
const FAILED: AgentTurn = {
    ...WORKING,
    status: null,
    error: 'The harness exited with code 1: Invalid API key, run /login',
    steps: STEPS.map(step => ({ ...step, endedAt: step.endedAt ?? NOW })),
};
const ANSWERED: AgentTurn = {
    ...WORKING,
    status: null,
    note: 'EMEA grew the most, 18% over the previous quarter. The script 2_region_growth compares the quarters.',
    steps: STEPS.map(step => ({ ...step, endedAt: step.endedAt ?? NOW })),
};
const LONG_STATUS: AgentTurn = {
    turnId: 1,
    question: 'Compare the revenue of every region and product over the last eight quarters',
    status: 'Write 4_revenue_by_region_and_product_over_the_last_eight_quarters',
    interrupted: false,
    error: null,
    note: null,
    files: [],
    steps: [{ kind: 'tool' as const, label: 'Write 4_revenue_by_region_and_product_over_the_last_eight_quarters', toolUseId: null, startedAt: NOW - 2_000, endedAt: null, failed: false }],
    scripts: [],
};

/// A record of the log of a workbook, `minutes` before now
interface DemoLine {
    minutes: number;
    target: string;
    text: string;
    failed: boolean;
    fields: LogRecord['keyValues'];
}

/// Something that happened in a workbook
function event(minutes: number, { source, text, detail, failed, scriptKey }: WorkbookEvent): DemoLine {
    return {
        minutes, text, target: WORKBOOK_STATUS_LOG_TARGET, failed: failed ?? false,
        fields: { source, detail: detail ?? undefined, scriptKey: scriptKey != null ? String(scriptKey) : undefined },
    };
}
/// A step of what ran, like the query executor and Execute All log it
function step(minutes: number, target: string, task: string, text = task): DemoLine {
    return { minutes, target, text, failed: false, fields: { task } };
}

/// The log of a workbook that the user worked in for a while
const LOG: DemoLine[] = [
    step(15, 'connection_registry', 'Connecting to Trino'),
    event(14, { source: 'connection', text: 'Connected to Trino' }),
    step(13, 'query_executor', 'Running 1_orders', 'Preparing query'),
    step(13, 'query_executor', 'Running 1_orders', 'Executing query'),
    step(12, 'query_executor', 'Running 1_orders', 'Received all batches'),
    event(12, { source: 'query', text: '1_orders ran', detail: 'in 412 ms · 1,204 rows', scriptKey: 1 }),
    step(9, 'workbook_feed', 'Attaching a file'),
    event(9, { source: 'files', text: 'Attached sales_2026.parquet' }),
    step(6, 'query_executor', 'Running 3_revenue', 'Executing query'),
    event(6, { source: 'query', text: '3_revenue failed', failed: true, scriptKey: 3, detail: `column "amt" does not exist
LINE 1: select region, sum(amt) from orders group by region
                          ^
HINT: Perhaps you meant to reference the column "orders.amount".` }),
    step(4, 'workbook_execution', 'Running all scripts', '1/5 · 1_orders'),
    step(3, 'workbook_execution', 'Running all scripts', '3/5 · 3_revenue'),
    event(3, { source: 'execute_all', text: 'Ran all scripts', detail: '5 scripts' }),
];

/// A situation of the bar
interface Situation {
    id: string;
    title: string;
    description: string;
    /// The conversation of the agent on the workbook
    conversation: AgentConversation | null;
    /// What runs or what needs the user, besides the agent
    status?: WorkbookStatus;
    /// What happened last, the end of the log
    lastEvent?: WorkbookEvent;
    /// A bar of its own below the dashboard, without the prompt
    standalone?: boolean;
    /// The landing view of an empty workbook
    landing?: boolean;
    /// The width of the bar
    width?: number;
}

function running(text: string, detail: string | null = null): WorkbookStatus {
    return { text, detail, busy: true, failed: false };
}

const SITUATIONS: Situation[] = [
    {
        id: 'ready',
        title: 'Nothing happened yet',
        description: 'A workbook that was just opened, no agent works on it.',
        conversation: null,
    },
    {
        id: 'query',
        title: 'A query runs',
        description: 'The script and its statement. The dot on Wobble pulses while anything runs.',
        conversation: null,
        status: running('Running 2_region_growth', 'statement 2/3'),
    },
    {
        id: 'ran',
        title: 'A query ran',
        description: 'Without anything running, Wobble tells what happened last.',
        conversation: null,
        lastEvent: { source: 'query', text: '2_region_growth ran', detail: 'in 1.24 s', scriptKey: 2 },
    },
    {
        id: 'failed',
        title: 'A query failed',
        description: 'A failed line in red, the log jumps to the script.',
        conversation: null,
        lastEvent: { source: 'query', text: '2_region_growth failed', detail: 'division by zero', failed: true, scriptKey: 2 },
    },
    {
        id: 'execute_all',
        title: 'Execute All',
        description: 'The progress of the run and the script it runs, instead of the queries of the run.',
        conversation: null,
        status: running('Running all scripts', '3/5 · 3_revenue'),
    },
    {
        id: 'connection',
        title: 'A connection is not connected',
        description: 'What needs the user comes after what runs and before what happened.',
        conversation: null,
        status: { text: 'Trino is not connected', detail: 'the connection failed', busy: false, failed: false },
    },
    {
        id: 'files',
        title: 'Files',
        description: 'Attaching files.',
        conversation: null,
        status: running('Attaching 2 files'),
    },
    {
        id: 'working',
        title: 'The agent works',
        description: 'The agent leads what runs, a click on Wobble shows its question in the log.',
        conversation: fakeConversation([WORKING]),
        lastEvent: { source: 'agent', text: 'Asked the agent: Which regions grew the most last quarter?' },
    },
    {
        id: 'failed',
        title: 'The agent failed',
        description: 'The harness exited with an error, the log tells why.',
        conversation: fakeConversation([FAILED]),
        lastEvent: { source: 'agent', text: 'The agent failed: Which regions grew the most last quarter?', detail: 'The harness exited with code 1: Invalid API key, run /login', failed: true },
    },
    {
        id: 'answered',
        title: 'The agent answered',
        description: 'The answer is a line of the log, the log shows the questions above the lines.',
        conversation: fakeConversation([ANSWERED]),
        lastEvent: { source: 'agent', text: 'The agent answered', detail: 'Which regions grew the most last quarter?', scriptKey: 2 },
    },
    {
        id: 'narrow',
        title: 'Narrow',
        description: 'A long status is cut off with an ellipsis.',
        conversation: fakeConversation([LONG_STATUS]),
        width: 440,
    },
    {
        id: 'standalone',
        title: 'Without the prompt',
        description: 'The bar of its own at the bottom of the dashboard, the dataflow and a read-only workbook.',
        conversation: null,
        status: running('Running all scripts', '2/5 · 2_region_growth'),
        standalone: true,
    },
    {
        id: 'landing',
        title: 'Landing view',
        description: 'The prompt of an empty workbook. The greeting is Wobble, the bar leaves its own Wobble out.',
        conversation: null,
        landing: true,
    },
];

/// The situations that wrote their log already, the log of the app keeps the records for the session
const LOGGED = new Set<string>();

/// Write the log of a situation to the log of the app under a workbook of its own, the log window shows it as well
function useSituationLog(situation: Situation): void {
    const logger = useLogger();
    React.useEffect(() => {
        const workbookId = situationWorkbookId(situation);
        if ((situation.status ?? situation.lastEvent) == null || LOGGED.has(workbookId)) return;
        LOGGED.add(workbookId);
        for (const line of situation.lastEvent == null ? LOG : [...LOG, event(0, situation.lastEvent)]) {
            logger.push({
                timestamp: Date.now() - line.minutes * 60_000,
                level: line.failed ? LogLevel.Warn : LogLevel.Info,
                target: line.target,
                message: line.text,
                context: null,
                tracing: null,
                keyValues: { workbookId, ...line.fields },
            });
        }
    }, [situation, logger]);
}

/// Every situation has a workbook of its own, with a log of its own
function situationWorkbookId(situation: Situation): string {
    return `${WORKBOOK_ID}_${situation.id}`;
}

/// The prompt of the feed with the real bar of the agent, built from the classes of the composer
function DemoPrompt(props: { situation: Situation }) {
    const { situation } = props;
    const conversation = situation.conversation;
    const activity = conversation != null ? agentActivity(conversation).kind : 'idle';
    useSituationLog(situation);
    const status = situation.status
        ?? workbookStatus({ agent: conversation, run: null, queries: [], connections: [] }, 0, situation.lastEvent ?? null);
    if (situation.standalone) {
        return <WorkbookStatusBar workbookId={situationWorkbookId(situation)} status={status} variant={WorkbookStatusBarVariant.Standalone} gaze={{ pointer: true }} />;
    }
    return (
        <div className={composerStyles.composer} data-variant={situation.landing ? 'hero' : 'docked'}
            data-agent={activity === 'idle' ? undefined : 'working'}>
            <div className={composerStyles.composer_bar}>
                <WorkbookStatusBar workbookId={situationWorkbookId(situation)} status={status} variant={WorkbookStatusBarVariant.Prompt}
                    conversation={conversation} wobble={!situation.landing} gaze={{ pointer: true }} />
            </div>
            {conversation != null && conversation.turns.length > 0 && <AgentPromptPanel conversation={conversation} onHide={() => { }} />}
            <div className={composerStyles.composer_prompt}>
                <div className={`${composerStyles.composer_editor} ${styles.editor}`}>
                    <span className={styles.editor_placeholder}>{conversation != null ? 'Ask the agent about this workbook, press Enter to send it' : 'Write a query, press Enter to run it and Shift+Enter for a new line'}</span>
                </div>
                <div className={composerStyles.composer_action_bar}>
                    <div className={composerStyles.composer_trailing_actions}>
                        <span className={styles.connection}><span className={styles.connection_dot} />Hyper</span>
                        <IconButton size={ButtonSize.Small} variant={ButtonVariant.Default} aria-label="Send" tooltipDirection="n">
                            <PaperAirplaneIcon />
                        </IconButton>
                    </div>
                </div>
            </div>
        </div>
    );
}

/// The bar of Wobble on the prompt of the feed and of its own, in the situations it shows
function WobbleBarPage(): React.ReactElement {
    const [surface, setSurface] = React.useState<(typeof SURFACES)[number]>('light');
    return (
        <div className={styles.root} data-surface={surface}>
            <div className={styles.header}>
                <h1 className={styles.title}>Wobble Bar</h1>
                <p className={styles.subtitle}>Wobble tells the status of the workbook on the prompt of the feed and below the other views. A click on Wobble opens the log, the conversation with the agent is in the prompt.</p>
                <div className={styles.controls}>
                    <SegmentedControl aria-label="Color scheme" size={SegmentedControlSize.Small} onChange={index => setSurface(SURFACES[index])}>
                        {SURFACES.map(value => (
                            <SegmentedControl.Button key={value} selected={value === surface}>{value === 'light' ? 'Light' : 'Dark'}</SegmentedControl.Button>
                        ))}
                    </SegmentedControl>
                </div>
            </div>
            <div className={styles.situations}>
                {SITUATIONS.map(situation => (
                    <section key={situation.id} className={styles.situation} aria-labelledby={`situation-${situation.id}`} data-testid={`situation-${situation.id}`}>
                        <h2 id={`situation-${situation.id}`} className={styles.situation_title}>{situation.title}</h2>
                        <p className={styles.situation_description}>{situation.description}</p>
                        {/* The log stands above the prompt, the stage keeps room for it */}
                        <div className={styles.stage} data-log={(situation.conversation?.turns.length ?? 0) > 0 ? '' : undefined} data-standalone={situation.standalone ? '' : undefined}>
                            <div className={styles.prompt_slot} style={situation.width != null ? { width: situation.width } : undefined}>
                                <DemoPrompt situation={situation} />
                            </div>
                        </div>
                    </section>
                ))}
            </div>
        </div>
    );
}

export default WobbleBarPage;
