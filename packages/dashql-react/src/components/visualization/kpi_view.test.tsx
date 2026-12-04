import * as React from 'react';
import { act } from '../../testing/react_act.js';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

import { buffers } from '@akohn/dashql';
import type * as arrow from 'apache-arrow';
import { QueryExecutionStatus, type QueryExecutionState } from '@akohn/dashql/platform/query/query_execution_state';
import { tableFromArrays } from '@akohn/dashql/platform/testing/arrow_fixtures';
import { TestLogger } from '@akohn/dashql/platform/testing/test_logger';
import type { CardCaption } from '@akohn/dashql/platform/workbook/script_types';
import { KpiView } from './kpi_view.js';
import { fakeQueryModel, fakeResultModel } from '../../testing/fake_models.js';
import { waitForRender } from '../../testing/react_act.js';
import { LoggerContext } from '../../logger.js';

const Spec = buffers.visualization.KpiSpecT;
const Delta = buffers.visualization.KpiDelta;

const SUCCEEDED = { queryId: 1, status: QueryExecutionStatus.SUCCEEDED } as QueryExecutionState;

function spec(value: string | null = null, x: string | null = null, delta = Delta.PREVIOUS) {
    return new Spec(value, x, delta);
}

describe('KpiView', () => {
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

    /// Render the card of a query, with a table the query succeeded with it as its result. Waits until the card read
    /// the rows of the result.
    async function render(table: arrow.Table | null, kpi = spec(), query: Partial<QueryExecutionState> = SUCCEEDED, caption: CardCaption | null = null) {
        const model = table == null ? fakeQueryModel({ queryId: 1, ...query }) : fakeResultModel(table, query);
        act(() => root.render(
            <LoggerContext.Provider value={new TestLogger()}>
                <KpiView model={model} spec={kpi} caption={caption} />
            </LoggerContext.Provider>,
        ));
        if (table != null) await waitForRender(() => expect(container.querySelector('[data-testid="card-placeholder"]:not(:has(span))')).toBeNull());
        return model;
    }

    const text = (testId: string) => container.querySelector(`[data-testid="${testId}"]`)?.textContent ?? null;

    it('shows the value, its change and the chart', async () => {
        await render(tableFromArrays({ day: new Int32Array([1, 2]), revenue: new Int32Array([100, 110]) }));
        expect(text('kpi-value')).toBe('110');
        expect(text('kpi-change')).toBe('▲ +10%');
        expect(container.querySelector('[data-testid="kpi-change"]')!.getAttribute('data-tone')).toBe('good');
        expect(text('kpi-versus')).toBe('vs 1');
        expect(container.querySelector('[data-testid="kpi-chart"]')).not.toBeNull();
        // The current value is a dot at the end of the line
        expect(container.querySelector('[data-testid="kpi-chart-end"]')).not.toBeNull();
    });

    it('compares with a base column and tones the change by the better direction', async () => {
        const table = tableFromArrays({ day: new Int32Array([1, 2]), revenue: new Int32Array([100, 110]), 'last week': new Int32Array([0, 100]) });
        await render(table, new Spec('revenue', 'day', Delta.PREVIOUS, buffers.visualization.KpiChart.BAR, 'last week', buffers.visualization.KpiBetter.DOWN));
        expect(text('kpi-change')).toBe('▲ +10%');
        expect(container.querySelector('[data-testid="kpi-change"]')!.getAttribute('data-tone')).toBe('bad');
        expect(text('kpi-versus')).toBe('vs last week');
        expect(container.querySelector('[data-testid="kpi-change"]')!.parentElement!.getAttribute('title')).toBe('Change against last week (100)');
    });

    it('labels the value with the column or with the caption of the card and its window', async () => {
        const table = tableFromArrays({ day: new Int32Array([1, 2]), revenue: new Int32Array([100, 110]) });
        await render(table);
        expect(text('kpi-label')).toBe('revenue');
        expect(text('kpi-window')).toBeNull();
        await render(table, spec(), SUCCEEDED, { title: 'Revenue', subtitle: 'Last 28 days' });
        expect(text('kpi-label')).toBe('Revenue · Last 28 days');
        expect(text('kpi-window')).toBe(' · Last 28 days');
    });

    it('shows a single row without change and chart, and a dash without rows', async () => {
        await render(tableFromArrays({ total: new Int32Array([42]) }));
        expect(text('kpi-value')).toBe('42');
        expect(text('kpi-change')).toBeNull();
        expect(container.querySelector('[data-testid="kpi-chart"]')).toBeNull();
        await render(tableFromArrays({ total: new Int32Array([]) }));
        expect(text('kpi-value')).toBe('–');
    });

    it('fits the chart to the card once the query succeeds and after a rerun', async () => {
        container.style.width = '300px';
        container.style.height = '150px';
        const table = tableFromArrays({ day: new Int32Array([1, 2]), revenue: new Int32Array([100, 110]) });
        const running = { queryId: 1, status: QueryExecutionStatus.RUNNING } as QueryExecutionState;
        const chartWidth = () => container.querySelector('[data-testid="kpi-chart"]')?.getAttribute('width') ?? null;
        // The card mounts while its query runs, the view of the result comes later
        await render(null, spec(), running);
        await render(table);
        expect(chartWidth()).toBe('300');
        container.style.width = '360px';
        await vi.waitFor(() => expect(chartWidth()).toBe('360'));
        // A rerun replaces the view of the result, the chart follows the size of the new one
        await render(null, spec(), { ...running, queryId: 2 });
        await render(table, spec(), { queryId: 2, status: QueryExecutionStatus.SUCCEEDED });
        expect(chartWidth()).toBe('360');
        container.style.width = '320px';
        await vi.waitFor(() => expect(chartWidth()).toBe('320'));
    });

    it('shows a placeholder for a missing column and a query that did not succeed', async () => {
        await render(tableFromArrays({ total: new Int32Array([1]) }), spec('revenue'));
        expect(text('card-placeholder')).toContain('Result has no column revenue');
        await render(null, spec(), { queryId: 1, status: QueryExecutionStatus.RUNNING });
        expect(container.querySelector('[data-testid="kpi-view"]')).toBeNull();
        expect(container.querySelector('[data-testid="card-placeholder"]')).not.toBeNull();
    });

    it('says why the read of the rows failed', async () => {
        const model = fakeResultModel(tableFromArrays({ total: new Int32Array([1]) }), SUCCEEDED);
        vi.mocked(model.computation!.previewRows).mockRejectedValueOnce(new Error('the result is not analyzed'));
        act(() => root.render(
            <LoggerContext.Provider value={new TestLogger()}>
                <KpiView model={model} spec={spec()} />
            </LoggerContext.Provider>,
        ));
        await waitForRender(() => expect(text('card-placeholder')).toBe('Failed to read the rows: the result is not analyzed'));
        expect(container.querySelector('[data-testid="kpi-view"]')).toBeNull();
    });

    it('reads the last rows of the result', async () => {
        const values = Int32Array.from({ length: 1200 }, (_, i) => i);
        const model = await render(tableFromArrays({ day: values, revenue: values }));
        expect(text('kpi-value')).toBe('1,199');
        expect(model.computation!.previewRows).toHaveBeenCalledWith(200, 1000, false);
        expect(text('capped-rows')).toBe('Showing the last 1,000 of 1,200 rows');
    });
});
