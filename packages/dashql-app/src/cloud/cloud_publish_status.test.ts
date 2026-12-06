import { afterEach, describe, expect, it, vi } from 'vitest';

import { IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';
import {
    cancelCloudPublish,
    clearCloudPublish,
    cloudPublishDone,
    cloudPublishFailed,
    cloudPublishReport,
    cloudPublishStatus,
    cloudPublishWithoutResults,
    startCloudPublish,
    trackCloudPublish,
    type CloudPublishReport,
    type CloudPublishStatus,
    type CloudPublishTracker,
} from './cloud_publish_status.js';
import type { CloudWorkbookVersion } from './cloud_store.js';

const REQUEST = { cloudId: 'cloud', asNew: true };
const VERSION = { workbookId: 'w', versionId: 'v', version: 4 } as CloudWorkbookVersion;
const PLAN: CloudPublishReport = {
    type: 'plan',
    steps: [
        { id: 'check' },
        { id: 'version' },
        { id: 'workbook_scripts', table: 'workbook_scripts', rows: 3 },
        { id: 'a1', data: 'attachment', name: 'sales.parquet' },
        { id: 'r1', data: 'result', name: 'top.sql' },
        { id: 'finish' },
    ],
};

function follow(state: CloudPublishStatus, reports: CloudPublishReport[], now = 0): CloudPublishStatus {
    return reports.reduce((state, report) => cloudPublishReport(state, report, now), state);
}

function steps(state: CloudPublishStatus): string[] {
    return state.steps.map(step => `${step.label}: ${IndicatorStatus[step.status]}`);
}

describe('Publishing a workbook', () => {
    it('names every step, counts its rows and times it', () => {
        let state = startCloudPublish(REQUEST, 100);
        expect(steps(state)).toEqual(['Export Workbook: Running']);
        state = follow(state, [PLAN, { type: 'step', id: 'check' }], 200);
        expect(steps(state)).toEqual([
            'Export Workbook: Succeeded', 'Check Cloud: Running', 'Create Version: None', 'Scripts: None',
            'Attachment sales.parquet: None', 'Result top.sql: None', 'Finish Version: None', 'Refresh Cloud: None',
        ]);
        expect(state.steps[0]).toMatchObject({ startedAt: 100, endedAt: 200 });
        // The rows of a workbook table are known from the start, those of a data table once it was read
        expect(state.steps.map(step => step.rows?.total ?? null)).toEqual([null, null, null, 3, null, null, null, null]);
        state = follow(state, [{ type: 'step', id: 'a1' }, { type: 'rows', sent: 0, total: 50 }, { type: 'rows', sent: 20, total: 50 }], 300);
        expect(state.steps.find(step => step.id === 'a1')).toMatchObject({ rows: { sent: 20, total: 50 }, startedAt: 300, endedAt: null });

        state = cloudPublishDone(follow(state, [{ type: 'step', id: 'finish' }, { type: 'step', id: 'refresh' }], 400), VERSION, 500);
        expect(state).toMatchObject({ phase: 'published', version: VERSION, endedAt: 500 });
        expect(state.steps.find(step => step.id === 'finish')).toMatchObject({ detail: 'Version 4', status: IndicatorStatus.Succeeded });
        expect(state.steps.find(step => step.id === 'refresh')).toMatchObject({ status: IndicatorStatus.Succeeded, endedAt: 500 });
    });

    it('holds the statement that the cloud runs until it answers', () => {
        let state = cloudPublishReport(startCloudPublish(REQUEST, 0), { type: 'statement', sql: `INSERT ${'x'.repeat(1000)}` }, 10);
        expect(state.statement).toMatchObject({ length: 1007, startedAt: 10, endedAt: null });
        expect(state.statement!.sql.length).toBeLessThan(1007);
        state = cloudPublishReport(state, { type: 'answered' }, 20);
        expect(state.statement).toBeNull();
    });

    it('keeps the statement and the step that failed while it removes the upload', () => {
        let state = follow(startCloudPublish(REQUEST, 0), [PLAN, { type: 'step', id: 'workbook_scripts' }, { type: 'statement', sql: 'INSERT scripts' }], 10);
        state = follow(state, [{ type: 'cleanup' }, { type: 'statement', sql: 'DELETE scripts' }, { type: 'answered' }], 20);
        expect(state.statement).toMatchObject({ sql: 'INSERT scripts', endedAt: 20 });
        expect(steps(state)).toContain('Scripts: Failed');
        expect(steps(state).at(-1)).toBe('Remove Partial Upload: Running');
        const failed = cloudPublishFailed(state, 'offline', 30);
        expect(failed).toMatchObject({ phase: 'failed', error: 'offline', statement: { sql: 'INSERT scripts' } });
        expect(steps(failed).at(-1)).toBe('Remove Partial Upload: Succeeded');
        // The removal may fail as well
        const left = cloudPublishFailed(cloudPublishReport(state, { type: 'cleanup_failed', error: 'gone' }, 30), 'offline', 30);
        expect(left.steps.at(-1)).toMatchObject({ status: IndicatorStatus.Failed, detail: 'gone' });
    });

    it('starts again without the results that are too large', () => {
        let state = follow(startCloudPublish(REQUEST, 0), [PLAN, { type: 'step', id: 'r1' }], 10);
        state = cloudPublishWithoutResults({ ...state, hidden: true }, 20);
        expect(state).toMatchObject({ resultsLeftOut: true, startedAt: 0, hidden: true });
        expect(steps(state)).toEqual(['Export Workbook: Running']);
    });

    describe('that is tracked', () => {
        afterEach(() => clearCloudPublish('w'));

        /// A publish that ends with its signal, after it removed its upload
        function start() {
            let tracker!: CloudPublishTracker;
            let removed!: () => void;
            const removal = new Promise<void>(resolve => { removed = resolve; });
            const run = trackCloudPublish('w', REQUEST, async given => {
                tracker = given;
                await new Promise<void>(resolve => given.signal.addEventListener('abort', () => resolve()));
                given.report({ type: 'cleanup' });
                await removal;
                throw new Error('the query was cancelled');
            });
            return { run, tracker, removed };
        }

        it('is cancelled by the user and leaves no status once its upload is removed', async () => {
            const { run, tracker, removed } = start();
            const ended = run.catch(error => error);
            tracker.report(PLAN);
            tracker.report({ type: 'step', id: 'check' });
            cancelCloudPublish('w');
            await vi.waitFor(() => expect(steps(cloudPublishStatus('w')!).at(-1)).toBe('Remove Partial Upload: Running'));
            expect(cloudPublishStatus('w')).toMatchObject({ phase: 'publishing', cancelling: true });
            // The step that was cancelled didn't fail
            expect(steps(cloudPublishStatus('w')!)).toContain('Check Cloud: Skip');
            removed();
            expect(await ended).toMatchObject({ name: 'AbortError' });
            expect(cloudPublishStatus('w')).toBeNull();
        });

        it('keeps the status of a failure until it is cleared', async () => {
            await expect(trackCloudPublish('w', REQUEST, async () => { throw new Error('offline'); })).rejects.toThrow('offline');
            expect(cloudPublishStatus('w')).toMatchObject({ phase: 'failed' });
            expect(cloudPublishStatus('w')!.error).toContain('offline');
            clearCloudPublish('w');
            expect(cloudPublishStatus('w')).toBeNull();
        });
    });
});
