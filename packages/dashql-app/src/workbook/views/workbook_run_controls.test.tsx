import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbookRunState } from '@akohn/dashql';

import { WorkbookConnectionAttentionContext } from '../connections/workbook_connection_attention.js';
import { WorkbookRunControls, useSkippedRunAttention, type WorkbookRunner } from './workbook_run_controls.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

/// A run of a workbook in a phase
function runState(phase: WorkbookRunState['phase'], extra: Partial<WorkbookRunState> = {}): WorkbookRunState {
    return {
        phase, busy: phase === 'planning' || phase === 'running' || phase === 'stopping', totalScripts: 5, completedScripts: 2,
        totalStatements: 9, completedStatements: 4, activeFileName: null, activeStatementIndex: null, activeStatementCount: null,
        error: null, skippedScripts: 0, skippedFiles: [], waitingFiles: [], failedScripts: [], step: null, ...extra,
    };
}

/// The run of a workbook as a plain model, its operations are spies
function fakeRunner(state: WorkbookRunState | null, extra: Partial<WorkbookRunner> = {}): WorkbookRunner {
    return { state, busy: state?.busy ?? false, ready: true, runActive: state?.busy ?? false, start: vi.fn(), stop: vi.fn(), ...extra };
}

describe('WorkbookRunControls', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });
    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    const showScript = vi.fn();
    const render = (runner: WorkbookRunner, startable = true) => act(() => root.render(
        <WorkbookRunControls workbookId="workbook" runner={runner} startable={startable} showScript={showScript} />,
    ));
    const executeAll = () => container.querySelector<HTMLButtonElement>('[data-testid="execute-all"]');
    const stopButton = () => container.querySelector<HTMLButtonElement>('[data-testid="stop-execution"]');
    const status = () => container.querySelector('[data-testid="execution-status"]')!;
    const statusText = () => container.querySelector('[data-testid="execution-progress"]')?.textContent;
    const details = () => document.querySelector('[data-testid="execution-details"]');
    const toggleDetails = () => act(() => container.querySelector<HTMLButtonElement>('[data-testid="execution-details-toggle"]')!.click());
    const closeDetails = () => act(() => document.querySelector<HTMLButtonElement>('[data-testid="execution-details-close"]')!.click());

    it('names the scripts that failed and shows them in the feed', () => {
        render(fakeRunner(runState('failed', {
            completedScripts: 3, error: 'aggregates are not allowed here',
            failedScripts: [{ fileName: 'events.sql', message: 'aggregates are not allowed here' }],
        })));
        expect(statusText()).toBe('3/5 completed · events failed');
        render(fakeRunner(runState('failed', {
            completedScripts: 3, error: 'aggregates are not allowed here',
            failedScripts: [
                { fileName: 'events.sql', message: 'aggregates are not allowed here' },
                { fileName: 'daily.sql', message: 'function "count_if" does not exist' },
            ],
        })));
        expect(statusText()).toBe('3/5 completed · 2 failed');
        toggleDetails();
        const failures = document.querySelector('[data-testid="execution-failures"]')!;
        expect(failures.textContent).toContain('function "count_if" does not exist');
        // The name of a failed script shows it in the feed and closes the details
        act(() => [...failures.querySelectorAll('button')].find(button => button.textContent === 'daily')!.click());
        expect(showScript).toHaveBeenCalledWith('daily.sql');
        expect(details()).toBeNull();
    });

    it('names the step that the run takes before its statements run', () => {
        render(fakeRunner(runState('planning', { step: { type: 'analyzing' } })));
        expect(statusText()).toBe('Analyzing...');
        // A compact bar shows the count in place of the text
        expect(status().textContent).toBe('Analyzing...2/5');
        render(fakeRunner(runState('planning', { step: { type: 'checking', fileName: 'shadow_samples.sql' } })));
        expect(statusText()).toBe('Checking shadow_samples...');
        render(fakeRunner(runState('planning', { step: { type: 'reading', fileName: 'shadow_samples.sql' } })));
        expect(statusText()).toBe('Reading shadow_samples...');
        render(fakeRunner(runState('running', { step: { type: 'mountingResults' } })));
        expect(statusText()).toBe('Mounting results...');
        render(fakeRunner(runState('planning')));
        expect(statusText()).toBe('Planning...');
        // A run that stops says so whatever its step
        render(fakeRunner(runState('stopping', { step: { type: 'reading', fileName: 'shadow_samples.sql' } })));
        expect(statusText()).toBe('Stopping · 2/5 completed');
    });

    it('starts the workbook once it can run', () => {
        const runner = fakeRunner(null);
        render(runner);
        expect(executeAll()?.disabled).toBe(false);
        expect(executeAll()?.getAttribute('aria-label')).toBe('Execute All');
        act(() => executeAll()!.click());
        expect(runner.start).toHaveBeenCalledWith();
        // Not while the scripts can't run, e.g. a connection is busy or there are none
        render(runner, false);
        expect(executeAll()?.disabled).toBe(true);
        // Nor while a script of the workbook runs
        render(fakeRunner(null, { runActive: true }));
        expect(executeAll()?.disabled).toBe(true);
        // Nor before the compute database that reads the stored results is set up
        render(fakeRunner(null, { ready: false }));
        expect(executeAll()?.disabled).toBe(true);
    });

    it('runs a target script with what it needs instead of the whole workbook', () => {
        const runner = fakeRunner(null);
        act(() => root.render(
            <WorkbookRunControls workbookId="workbook" runner={runner} startable showScript={showScript}
                target={{ index: 2, fileName: 'orders.sql' }} />,
        ));
        expect(executeAll()?.textContent).toBe('Execute');
        expect(executeAll()?.getAttribute('aria-label')).toBe('Execute orders with what it needs');
        act(() => executeAll()!.click());
        expect(runner.start).toHaveBeenCalledExactlyOnceWith({ targets: [2] });
    });

    it('shows the execution progress and stops the running workbook', () => {
        const running = runState('running', { activeFileName: '3_customers.sql', activeStatementIndex: 2, activeStatementCount: 3 });
        const runner = fakeRunner(running);
        render(runner);
        expect(status().getAttribute('data-phase')).toBe('running');
        expect(container.querySelector('[data-testid="execution-indicator"]')).not.toBeNull();
        expect(details()).toBeNull();
        toggleDetails();
        expect(details()?.textContent).toContain('3_customers.sql');
        closeDetails();
        expect(details()).toBeNull();
        expect(executeAll()).toBeNull();
        const button = stopButton()!;
        expect(button.disabled).toBe(false);
        act(() => button.click());
        expect(runner.stop).toHaveBeenCalledOnce();

        render(fakeRunner({ ...running, phase: 'stopping' }));
        expect(status().getAttribute('data-phase')).toBe('stopping');
        expect(stopButton()?.disabled).toBe(true);
        expect(stopButton()).toBe(button);

        render(fakeRunner({ ...running, phase: 'failed', busy: false, error: 'Backend failure' }));
        expect(status().getAttribute('data-phase')).toBe('failed');
        expect(stopButton()).toBeNull();
        expect(executeAll()).toBe(button);
        expect(status().getAttribute('aria-label')).toContain('Backend failure');
        expect(details()).toBeNull();
        toggleDetails();
        expect(details()?.textContent).toContain('Backend failure');
        expect(details()?.textContent).toContain('3_customers.sql');
        closeDetails();
        expect(details()).toBeNull();

        render(fakeRunner({ ...running, phase: 'succeeded', busy: false, completedScripts: 5 }));
        expect(status().getAttribute('data-phase')).toBe('succeeded');
        expect(statusText()).toContain('5/5 succeeded');
        toggleDetails();
        expect(details()).not.toBeNull();
    });

    it('keeps the running status indicator mounted as execution progress changes', () => {
        const running = runState('running', { completedScripts: 1, completedStatements: 1 });
        render(fakeRunner(running));
        const indicator = container.querySelector('[data-testid="execution-indicator"] svg');
        expect(indicator).not.toBeNull();
        render(fakeRunner({ ...running, completedScripts: 2, completedStatements: 4 }));
        expect(container.querySelector('[data-testid="execution-indicator"] svg')).toBe(indicator);
    });

    it('names the scripts that a run skipped for their connections', () => {
        render(fakeRunner(runState('succeeded', { completedScripts: 3, skippedScripts: 2, skippedFiles: ['2.sql', '3.sql'] })));
        expect(statusText()).toContain('3/5 completed · 2 need a connection');
        expect(status().getAttribute('title')).toBe('Need a connection: 2.sql, 3.sql');
        render(fakeRunner(runState('succeeded', { completedScripts: 3 })));
        expect(statusText()).toContain('3/5 succeeded');
    });
});

describe('useSkippedRunAttention', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });
    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    function Probe(props: { runner: WorkbookRunner }) {
        useSkippedRunAttention('workbook', props.runner);
        return null;
    }

    it('points at the connections once a run skipped the scripts that need them', async () => {
        const attention = { active: false, request: vi.fn<() => void>() };
        const render = (phase: WorkbookRunState['phase'], skippedScripts: number) => act(() => root.render(
            <WorkbookConnectionAttentionContext.Provider value={attention}>
                <Probe runner={fakeRunner(runState(phase, { skippedScripts, skippedFiles: ['2.sql', '3.sql'].slice(0, skippedScripts) }))} />
            </WorkbookConnectionAttentionContext.Provider>,
        ));
        // A run that settled before the page mounted points at nothing
        // The effects of a render in act run before it returns
        render('succeeded', 2);
        expect(attention.request).not.toHaveBeenCalled();
        render('running', 2);
        expect(attention.request).not.toHaveBeenCalled();
        // The request lands with the commit of the settled run
        render('succeeded', 2);
        await vi.waitFor(() => expect(attention.request).toHaveBeenCalledExactlyOnceWith());
        render('succeeded', 2);
        expect(attention.request).toHaveBeenCalledOnce();
        // A run that skipped nothing points at nothing
        render('running', 0);
        render('succeeded', 0);
        expect(attention.request).toHaveBeenCalledOnce();
    });
});
