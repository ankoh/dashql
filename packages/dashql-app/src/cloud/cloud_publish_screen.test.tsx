import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { LoggerProvider } from '../host/logger_provider.js';
import { CloudPublishCard, CloudPublishScreen } from './cloud_publish_screen.js';
import {
    clearCloudPublish, cloudPublishFailed, cloudPublishReport, cloudPublishStatus, startCloudPublish, trackCloudPublish, useCloudPublishStatus,
    type CloudPublishReport, type CloudPublishStatus,
} from './cloud_publish_status.js';
import type { CloudWorkbookVersion } from './cloud_store.js';
import type { CloudWorkbooks } from './cloud_workbooks.js';

describe('the screen of a publish', () => {
    let root: ReturnType<typeof createTestRoot>;
    const handlers = { onHide: vi.fn(), onCancel: vi.fn(), onRetry: vi.fn(), onClose: vi.fn() };
    beforeEach(() => {
        root = createTestRoot();
        for (const handler of Object.values(handlers)) handler.mockReset();
    });
    afterEach(() => root.unmount());

    const find = (testId: string) => root.container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    const click = (testId: string) => act(() => find(testId)!.click());
    const render = async (status: CloudPublishStatus) => await root.render(
        <CloudPublishCard status={status} workbookName="Sales" cloudName="Team" {...handlers} />,
    );

    /// A publish that sends the columns of a catalog, the cloud runs an INSERT for 23 seconds already
    function waiting(): CloudPublishStatus {
        const now = Date.now();
        const reports: [number, CloudPublishReport][] = [
            [60_000, { type: 'plan', steps: [{ id: 'check' }, { id: 'connection_catalog_columns', table: 'connection_catalog_columns', rows: 5000 }, { id: 'finish' }] }],
            [60_000, { type: 'step', id: 'check' }],
            [58_000, { type: 'step', id: 'connection_catalog_columns' }],
            [23_000, { type: 'rows', sent: 1200, total: 5000 }],
            [23_000, { type: 'statement', sql: `INSERT INTO "connection_catalog_columns" ${'x'.repeat(500_000)}` }],
        ];
        return reports.reduce((state, [ago, report]) => cloudPublishReport(state, report, now - ago), startCloudPublish({ cloudId: 'cloud', asNew: true }, now - 61_000));
    }

    it('tells the rows of every step and the statement that the cloud runs, with how long it runs', async () => {
        await render(waiting());
        expect(find('cloud-publish-screen')!.dataset.phase).toBe('publishing');
        expect(find('cloud-publish-total')!.textContent).toMatch(/^2 of 5 steps · 1m 0\ds$/);
        expect(find('cloud-publish-step-check')!.textContent).toBe('2 s');
        expect(find('cloud-publish-step-connection_catalog_columns')!.textContent).toMatch(/^1,200 of 5,000 rows · 5\d s$/);
        const statement = find('cloud-publish-statement')!.textContent!;
        expect(statement).toContain('Waiting for the cloud to run');
        expect(statement).toMatch(/500 kB · 2\d s/);
        expect(statement).toContain('INSERT INTO "connection_catalog_columns"');
        expect(statement.length).toBeLessThan(600);

        click('cloud-publish-hide');
        expect(handlers.onHide).toHaveBeenCalledOnce();
        click('cloud-publish-cancel');
        expect(handlers.onCancel).toHaveBeenCalledOnce();
        // It cancels once
        await render({ ...waiting(), cancelling: true });
        expect((find('cloud-publish-cancel') as HTMLButtonElement).disabled).toBe(true);
    });

    it('tells why a publish failed with its statement, and publishes again', async () => {
        await render(cloudPublishFailed(waiting(), 'table does not exist', Date.now()));
        expect(root.container.querySelector('[role="alert"]')!.textContent).toBe('table does not exist');
        expect(find('cloud-publish-statement')!.textContent).toContain('The statement that failed');
        expect(find('cloud-publish-cancel')).toBeNull();
        click('cloud-publish-retry');
        expect(handlers.onRetry).toHaveBeenCalledOnce();
        click('cloud-publish-close');
        expect(handlers.onClose).toHaveBeenCalledOnce();
    });
});

describe('the end of a publish', () => {
    const VERSION = { workbookId: 'published', versionId: 'v1', version: 1 } as CloudWorkbookVersion;
    let root: ReturnType<typeof createTestRoot>;
    let finish: () => void;
    const open = vi.fn(async () => 'preview');
    beforeEach(() => {
        root = createTestRoot();
        open.mockClear();
    });
    afterEach(() => {
        root.unmount();
        for (const workbookId of ['a', 'b']) clearCloudPublish(workbookId);
    });

    /// Publish a workbook until `finish`
    function start(workbookId: string) {
        void trackCloudPublish(workbookId, { cloudId: 'cloud', asNew: true }, () => new Promise(resolve => { finish = () => resolve(VERSION); }));
    }
    /// The screen of the workbook that is shown, and the phases that a component next to it sees, like the status log
    const phases: (string | null)[] = [];
    function Phases() {
        const phase = useCloudPublishStatus('a')?.phase ?? null;
        React.useEffect(() => { phases.push(phase); }, [phase]);
        return null;
    }
    const dependencies = { useCloudWorkbooks: () => ({ open, publish: vi.fn() }) as unknown as CloudWorkbooks };
    const show = (workbookId: string) => root.render(
        <LoggerProvider>
            <CloudPublishScreen workbookId={workbookId} workbookName="Sales" dependencies={dependencies} />
            <Phases />
        </LoggerProvider>,
    );

    it('opens the version once, after the status showed that the workbook is published', async () => {
        phases.length = 0;
        start('a');
        show('a');
        finish();
        await waitForRender(() => expect(phases).toEqual(['publishing', 'published', null]));
        expect(open).toHaveBeenCalledExactlyOnceWith('cloud', 'published', { versionId: 'v1', preview: true, name: 'Sales' });
        expect(cloudPublishStatus('a')).toBeNull();
    });

    it('opens nothing once another workbook is shown, the card tells the end when the workbook shows again', async () => {
        start('a');
        show('a');
        show('b');
        finish();
        await vi.waitFor(() => expect(cloudPublishStatus('a')?.phase).toBe('published'));
        show('a');
        expect(root.container.querySelector<HTMLElement>('[data-testid="cloud-publish-screen"]')!.dataset.phase).toBe('published');
        expect(open).not.toHaveBeenCalled();
    });
});
