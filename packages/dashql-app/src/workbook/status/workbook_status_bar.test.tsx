import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkbookPromptSize, WorkbookStatusBar, WorkbookStatusBarVariant } from './workbook_status_bar.js';
import { WorkbookStatusContext, WorkbookStatusStore } from './workbook_status_store.js';
import { WorkbookStatusSource, WorkbookStatusTone, type WorkbookStatus } from './workbook_status.js';
import type { AgentSession, AgentTurn } from '../../agent/agent_session.js';
import { getGlobalLogger, LoggerProvider } from '../../host/logger_provider.js';
import { FakeRuntime } from '@akohn/dashql-react/testing/fake_runtime';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

function agentSession(turns: AgentTurn[] = []): AgentSession {
    return {
        workbookId: 'w1',
        harness: 'claude',
        turns,
        onReset: vi.fn(),
        onShowScript: vi.fn(),
        onStop: vi.fn(),
    };
}

const working: AgentTurn = {
    turnId: 1, question: 'how many orders', status: 'Check orders', interrupted: false, error: null, note: null, files: [],
    steps: [{ kind: 'tool', label: 'Check orders', toolUseId: null, startedAt: 0, endedAt: null, failed: false }],
    scripts: [],
};
const answered: AgentTurn = {
    turnId: 1, question: 'how many orders', status: null, interrupted: false, error: null, note: 'There are 42 orders', files: [], steps: [], scripts: [],
};

function status(key: string, tone: WorkbookStatusTone, text: string, extra: Partial<WorkbookStatus> = {}): WorkbookStatus {
    return { key, source: WorkbookStatusSource.Query, tone, text, at: Date.UTC(2026, 10, 14, 10, 0, 0), ...extra };
}

describe('Workbook status bar', () => {
    let container: HTMLDivElement;
    let root: Root;
    let store: WorkbookStatusStore;
    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        store = new WorkbookStatusStore();
    });
    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    function render(props: Partial<React.ComponentProps<typeof WorkbookStatusBar>> = {}) {
        act(() => root.render(
            <FakeRuntime><LoggerProvider>
                <WorkbookStatusContext.Provider value={store}>
                    <WorkbookStatusBar workbookId="w1" variant={WorkbookStatusBarVariant.Prompt} paused {...props} />
                </WorkbookStatusContext.Provider>
            </LoggerProvider></FakeRuntime>,
        ));
    }

    const statusLine = () => container.querySelector<HTMLElement>('[data-testid="workbook-status"]')!;
    const wobble = () => container.querySelector<HTMLButtonElement>('[data-testid="workbook-wobble"]')!;
    const bubble = () => container.querySelector('[data-testid="workbook-bubble"]');
    const busyDot = () => container.querySelector('[data-testid="workbook-wobble-dot"]');
    const agentState = () => container.querySelector<HTMLElement>('[data-testid="workbook-agent-state"]');

    it('leads with Wobble and is ready while nothing happened', () => {
        render();
        expect(container.querySelector('[data-testid="workbook-status-bar"]')!.firstElementChild).toBe(wobble());
        expect(statusLine().textContent).toBe('Ready');
        expect(busyDot()).toBeNull();
        // Without the session of an agent, the bar shows no agent
        expect(agentState()).toBeNull();
    });

    it('tells what runs first, then what needs the user, then what happened last', () => {
        render();
        act(() => store.setOutcome('w1', status('a', WorkbookStatusTone.Success, '1_orders ran', { detail: 'in 12 ms' })));
        expect(statusLine().textContent).toBe('1_orders ran in 12 ms');
        act(() => store.setLive('w1', 'connections', [status('c', WorkbookStatusTone.Attention, 'Trino is not connected', { source: WorkbookStatusSource.Connection })]));
        expect(statusLine().textContent).toBe('Trino is not connected');
        act(() => store.setLive('w1', 'queries', [status('q', WorkbookStatusTone.Progress, 'Running 2_revenue')]));
        expect(statusLine().textContent).toBe('Running 2_revenue');
        expect(statusLine().dataset.tone).toBe('progress');
        expect(busyDot()).not.toBeNull();
        act(() => store.setLive('w1', 'queries', []));
        expect(busyDot()).toBeNull();
        // Another workbook has a status of its own
        act(() => store.setOutcome('w2', status('b', WorkbookStatusTone.Failed, '1_other failed')));
        expect(statusLine().textContent).toBe('Trino is not connected');
    });

    it('shows the records of the log of the app that belong to the workbook in the bubble of Wobble', async () => {
        render();
        const logger = getGlobalLogger()!;
        act(() => wobble().click());
        expect(container.querySelector('[data-testid="workbook-bubble-empty"]')).not.toBeNull();
        // The log is dark in both color schemes
        expect(getComputedStyle(bubble()!).colorScheme).toBe('dark');
        act(() => {
            logger.info('1_orders ran', { workbookId: 'w1', scriptKey: '1', detail: 'in 12 ms' }, 'workbook_status');
            logger.info('Another workbook ran', { workbookId: 'w2' }, 'workbook_status');
            logger.warn('Running all scripts failed', { workbookId: 'w1', error: 'boom' }, 'workbook_execution');
        });
        await vi.waitFor(() => expect(container.querySelectorAll('[data-testid="workbook-log-line"]')).toHaveLength(2));
        const lines = [...container.querySelectorAll<HTMLElement>('[data-testid="workbook-log-line"]')];
        expect(lines.map(line => line.dataset.level)).toEqual(['info', 'warn']);
        // A line is short: the time, the level, the message and the target
        expect(lines[0].textContent).toContain('1_orders ran');
        expect(lines[0].textContent).toContain('workbook_status');
        expect(lines[0].textContent).not.toContain('in 12 ms');
        // A click shows the fields of the record, as in the log window
        act(() => lines[0].querySelector('button')!.click());
        expect(lines[0].hasAttribute('data-selected')).toBe(true);
        await vi.waitFor(() => expect(document.body.textContent).toContain('in 12 ms'));
        act(() => document.body.querySelector<HTMLButtonElement>('[aria-label="Next log"]')!.click());
        await vi.waitFor(() => expect(document.body.textContent).toContain('boom'));
        act(() => container.querySelector<HTMLButtonElement>('[data-testid="workbook-bubble-close"]')!.click());
        expect(bubble()).toBeNull();
    });

    it('leaves the bubble closed while the agent works and keeps the conversation out of the log', () => {
        render({ session: agentSession() });
        expect(bubble()).toBeNull();
        expect(agentState()!.dataset.state).toBe('idle');
        expect(agentState()!.textContent).toBe('Claude Code');
        render({ session: agentSession([working]) });
        expect(bubble()).toBeNull();
        expect(agentState()!.dataset.state).toBe('working');
        // The log is only the log, the conversation is in the prompt
        act(() => wobble().click());
        expect(bubble()).not.toBeNull();
        expect(container.querySelector('[data-testid="composer-agent"]')).toBeNull();
        render({ session: agentSession([answered]) });
        expect(bubble()).not.toBeNull();
    });

    it('shows the conversation on a click on the agent', () => {
        const onShowAgent = vi.fn();
        render({ session: agentSession([answered]) });
        expect(agentState()!.tagName).toBe('SPAN');
        render({ session: agentSession([answered]), onShowAgent });
        expect(agentState()!.tagName).toBe('BUTTON');
        act(() => agentState()!.click());
        expect(onShowAgent).toHaveBeenCalledOnce();
        expect(bubble()).toBeNull();
    });

    it('shows and hides the prompt below it on a click on the bar, its caret steps through the sizes', () => {
        const onSize = vi.fn();
        render();
        const bar = () => container.querySelector<HTMLElement>('[data-testid="workbook-status-bar"]')!;
        const toggle = () => container.querySelector<HTMLButtonElement>('[data-testid="workbook-prompt-toggle"]');
        // Without a prompt the bar takes no click
        expect(toggle()).toBeNull();
        expect(bar().dataset.prompt).toBeUndefined();

        // The bar shows the prompt, the caret shrinks it to Wobble
        render({ prompt: { size: WorkbookPromptSize.Bar, onSize } });
        expect(bar().dataset.prompt).toBe('bar');
        expect(toggle()!.getAttribute('aria-expanded')).toBe('false');
        expect(toggle()!.getAttribute('aria-label')).toBe('Shrink the prompt to Wobble');
        act(() => statusLine().click());
        expect(onSize).toHaveBeenLastCalledWith(WorkbookPromptSize.Expanded);
        act(() => toggle()!.click());
        expect(onSize).toHaveBeenLastCalledWith(WorkbookPromptSize.Wobble);
        // Wobble and its log keep their clicks
        act(() => wobble().click());
        expect(bubble()).not.toBeNull();
        act(() => (bubble() as HTMLElement).click());
        expect(onSize).toHaveBeenCalledTimes(2);

        // The expanded prompt shrinks into the bar on a click on the bar and on its caret
        render({ prompt: { size: WorkbookPromptSize.Expanded, onSize } });
        expect(bar().dataset.prompt).toBe('expanded');
        expect(toggle()!.getAttribute('aria-label')).toBe('Shrink the prompt to its bar');
        act(() => toggle()!.click());
        expect(onSize).toHaveBeenLastCalledWith(WorkbookPromptSize.Bar);

        // Shrunk to Wobble, the caret shows the prompt again
        render({ prompt: { size: WorkbookPromptSize.Wobble, onSize } });
        expect(bar().dataset.prompt).toBe('wobble');
        expect(toggle()!.getAttribute('aria-label')).toBe('Show the prompt');
        act(() => toggle()!.click());
        expect(onSize).toHaveBeenLastCalledWith(WorkbookPromptSize.Expanded);
    });

    it('leaves Wobble out on the landing view', () => {
        render({ wobble: false });
        expect(container.querySelector('[data-testid="workbook-wobble"]')).toBeNull();
        expect(agentState()).toBeNull();
        expect(statusLine().textContent).toBe('Ready');
    });
});
