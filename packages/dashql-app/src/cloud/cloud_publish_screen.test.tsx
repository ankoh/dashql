import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@akohn/dashql-react/testing/react_act';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { CloudPublishCard } from './cloud_publish_screen.js';
import { cloudPublishFailed, cloudPublishReport, startCloudPublish, type CloudPublishReport, type CloudPublishStatus } from './cloud_publish_status.js';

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
