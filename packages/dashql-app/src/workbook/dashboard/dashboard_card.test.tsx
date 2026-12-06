import * as React from 'react';
import * as arrow from 'apache-arrow';
import { DndContext } from '@dnd-kit/core';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { QueryExecutionStatus } from '@akohn/dashql/platform/query/query_execution_state';
import type { ScriptData } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { DashboardCard, type DashboardCardDependencies, type DashboardCardProps } from './dashboard_card.js';
import { markdownTemplate } from './dashboard_source.js';
import { NEW_CHART_SPEC } from '../chart_builder/chart_spec_paths.js';
import { queryModelOf, resultTableOf, WithResultTables } from '../../tests/result_tables.js';
import { RenderScheduleContext } from '@akohn/dashql-react/components/deferred';
import { IMMEDIATE_SCHEDULE, type RenderSchedule } from '@akohn/dashql-react/dom/calm_frames';
import { fakeScriptModel } from '@akohn/dashql-react/testing/fake_models';
import type { QueryModel } from '@akohn/dashql-react/models/query_model';
import type { ScriptModel } from '@akohn/dashql-react/models/script_model';
import { WorkbookReadOnlyContext } from '../workbook_read_only.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

/// The model of the latest query of the script
const SEVEN = queryModelOf({ queryId: 7 } as never);

const dependencies = {
    QueryResultPanel: (props: { onShowTable?: () => void }) => <div data-testid="output" onClick={props.onShowTable}>output</div>,
    VisualizationDispatch: () => <div data-testid="visualization">visualization</div>,
    ScriptEditor: () => <div data-testid="content">content</div>,
} as unknown as DashboardCardDependencies;

const script = {
    scriptKey: 1,
    fileName: '1_sales.sql',
    latestQueryId: 7,
    annotations: {
        visualizeQuery: { renderer: 'vegalite', sql: 'select 1', statementId: 0, vegaLiteSpec: {} },
    },
} as ScriptData;

/// A card of a script with a model, the latest query and the props that a test gives
function card(options: { script?: ScriptData; query?: QueryModel | null; model?: Partial<ScriptModel> } & Partial<Omit<DashboardCardProps, 'model'>> = {}): React.ReactElement {
    const { script: cardScript = script, query = SEVEN, model, ...props } = options;
    return (
        <DndContext>
            <WithResultTables><DashboardCard
                model={fakeScriptModel({ script: cardScript, query, ...model })}
                placement={{ id: 1, section: 'visualizations', row: 0, column: 0, width: 6, height: 3 }}
                columnStep={100}
                rowStep={108}
                onResize={vi.fn()}
                onResizeCancel={vi.fn()}
                shifted={false}
                onVisualize={vi.fn()}
                onOpenChart={vi.fn()}
                onRemoveVisualization={vi.fn()}
                onOpenEditor={vi.fn()}
                onOpenTable={vi.fn()}
                onRename={vi.fn()}
                onDelete={vi.fn()}
                online
                dependencies={dependencies}
                {...props}
            /></WithResultTables>
        </DndContext>
    );
}

describe('DashboardCard', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        act(() => root.render(card()));
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('shows a read-only card with its script, nothing that moves, runs or changes it', () => {
        const onOpenEditor = vi.fn();
        act(() => root.render(
            <WorkbookReadOnlyContext.Provider value={true}>{card({ onOpenEditor })}</WorkbookReadOnlyContext.Provider>,
        ));
        const find = (selector: string) => container.querySelector<HTMLElement>(selector);
        expect(find('[data-dashboard-card="1"]')!.hasAttribute('data-read-only')).toBe(true);
        expect(find('[data-testid="dashboard-card-read-only"]')).not.toBeNull();
        expect(find('[aria-label="Move 1_sales"], [aria-label^="Move "]')).toBeNull();
        expect(find('[aria-label^="Resize "]')).toBeNull();
        expect(find('[data-testid="dashboard-card-run"]')).toBeNull();
        expect(find('[data-testid="dashboard-card-chart-builder"]')).toBeNull();
        // The renderer that the card shows stays selected, the others are disabled
        const renderers = [...container.querySelectorAll<HTMLButtonElement>('[data-testid^="dashboard-card-renderer-"]')];
        expect(renderers.filter(button => !button.disabled)).toHaveLength(1);
        act(() => find('[data-testid="dashboard-card-edit"]')!.click());
        expect(onOpenEditor).toHaveBeenCalledWith(1);
    });

    it('shows the skeleton of a result until a calm frame renders it', () => {
        // The schedule runs its tasks when the test says so
        const tasks: (() => void)[] = [];
        const schedule: RenderSchedule = { ...IMMEDIATE_SCHEDULE, schedule: task => { tasks.push(task); return () => {}; }, hold: vi.fn() };
        const result = { schema: { fields: [{ name: 'region' }] } };
        const model = queryModelOf({ queryId: 7, status: QueryExecutionStatus.SUCCEEDED, resultTable: resultTableOf(result as never) } as never);
        act(() => root.render(
            <RenderScheduleContext.Provider value={schedule}>
                {card({ query: model })}
            </RenderScheduleContext.Provider>,
        ));
        expect(container.querySelector('[data-testid="skeleton"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="visualization"]')).toBeNull();
        expect(tasks).toHaveLength(1);
        act(() => tasks.shift()!());
        expect(container.querySelector('[data-testid="skeleton"]')).toBeNull();
        expect(container.querySelector('[data-testid="visualization"]')).not.toBeNull();
    });

    it('shows a skeleton instead of its older result while it waits for the run of the workbook', async () => {
        const result = { schema: { fields: [{ name: 'region' }] } };
        const query = queryModelOf({ queryId: 7, status: QueryExecutionStatus.SUCCEEDED, resultTable: resultTableOf(result as never) } as never);
        const render = (waiting: boolean) => act(() => root.render(
            <RenderScheduleContext.Provider value={IMMEDIATE_SCHEDULE}>
                {card({ query, model: { waiting, runActive: waiting } })}
            </RenderScheduleContext.Provider>,
        ));
        render(true);
        expect(container.querySelector('[data-testid="skeleton"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="visualization"]')).toBeNull();
        // The result renders in a frame of its own, the update of the effect of `Deferred` renders after the act
        render(false);
        await waitForRender(() => {
            expect(container.querySelector('[data-testid="skeleton"]')).toBeNull();
            expect(container.querySelector('[data-testid="visualization"]')).not.toBeNull();
        });
    });

    it('keeps its result mounted when the result fades or fits again', async () => {
        const result = { schema: { fields: [{ name: 'region' }] } };
        const query = queryModelOf({ queryId: 7, status: QueryExecutionStatus.SUCCEEDED, resultTable: resultTableOf(result as never) } as never);
        const outdated = { connectionName: 'Hyper', offline: false, upstream: null, inputs: [{ name: 'min_month', literal: '6' }] };
        const render = (model: Partial<ScriptModel>) => act(() => root.render(
            <RenderScheduleContext.Provider value={IMMEDIATE_SCHEDULE}>
                {card({ query, model })}
            </RenderScheduleContext.Provider>,
        ));
        render({ outdated: null });
        await waitForRender(() => expect(container.querySelector('[data-testid="visualization"]')).not.toBeNull());
        const shown = container.querySelector('[data-testid="visualization"]');
        // A remounted result would show the skeleton until a calm frame and render the chart again
        for (const next of [outdated, null]) {
            render({ outdated: next });
            expect(container.querySelector('[data-testid="skeleton"]')).toBeNull();
            expect(container.querySelector('[data-testid="visualization"]')).toBe(shown);
        }
    });

    it('fades an outdated result and names its offline connection and the values that it does not show', async () => {
        const result = { schema: { fields: [{ name: 'region' }] } };
        const query = queryModelOf({ queryId: 7, status: QueryExecutionStatus.SUCCEEDED, resultTable: resultTableOf(result as never) } as never);
        const outdated = { connectionName: 'Hyper', offline: true, upstream: null, inputs: [{ name: 'min_month', literal: '6' }] };
        const render = (model: Partial<ScriptModel>, cardScript = script) => act(() => root.render(
            <RenderScheduleContext.Provider value={IMMEDIATE_SCHEDULE}>
                {card({ query, model, script: cardScript })}
            </RenderScheduleContext.Provider>,
        ));
        render({ outdated });
        await waitForRender(() => expect(container.querySelector('[data-testid="visualization"]')).not.toBeNull());
        // One row along the bottom of the result tells it, the header shows nothing more
        expect(container.querySelector('[data-testid="outdated-result-icon"]')).toBeNull();
        const strip = container.querySelector('[data-testid="outdated-result-strip"]');
        expect(strip?.getAttribute('data-offline')).toBe('true');
        expect(strip?.textContent).toContain('Hyper offline');
        expect(strip?.textContent).toContain('Not updated for :min_month = 6');
        // A collapsed card hides its result, an icon in its header tells it
        render({ outdated }, { ...script, annotations: {} } as ScriptData);
        expect(container.querySelector('[data-testid="outdated-result-strip"]')).toBeNull();
        expect(container.querySelector('[data-testid="outdated-result-icon"]')?.getAttribute('aria-label'))
            .toBe('Hyper offline: not updated for :min_month = 6');
        // A card whose result fits its script again, e.g. the input went back to its value, shows neither
        render({ outdated: null });
        expect(container.querySelector('[data-testid="outdated-result-icon"]')).toBeNull();
        expect(container.querySelector('[data-testid="outdated-result-strip"]')).toBeNull();
        // The result renders in a frame of its own again, the update of the effect of `Deferred` renders after the act
        await waitForRender(() => expect(container.querySelector('[data-testid="visualization"]')).not.toBeNull());
    });

    it('names the script upstream whose outdated result its result was computed over', async () => {
        const result = { schema: { fields: [{ name: 'region' }] } };
        const query = queryModelOf({ queryId: 7, status: QueryExecutionStatus.SUCCEEDED, resultTable: resultTableOf(result as never) } as never);
        const run = vi.fn();
        const render = (outdated: ScriptModel['outdated']) => act(() => root.render(
            <RenderScheduleContext.Provider value={IMMEDIATE_SCHEDULE}>
                {card({ query, model: { outdated, run } })}
            </RenderScheduleContext.Provider>,
        ));
        // The script upstream reads the input on its offline connection: no run, its values
        render({ connectionName: 'Hyper #2', offline: true, upstream: 'orders.sql', inputs: [{ name: 'min_month', literal: '6' }] });
        await waitForRender(() => expect(container.querySelector('[data-testid="visualization"]')).not.toBeNull());
        let strip = container.querySelector('[data-testid="outdated-result-strip"]');
        expect(strip?.textContent).toContain('Hyper #2 offline');
        expect(strip?.textContent).toContain('Not updated for :min_month = 6');
        expect(strip?.querySelector('button')).toBeNull();
        // The text of the script upstream changed without a run
        render({ connectionName: 'Hyper', offline: false, upstream: 'orders.sql', inputs: [] });
        strip = container.querySelector('[data-testid="outdated-result-strip"]');
        expect(strip?.textContent).toContain('Not updated since orders.sql changed');
    });

    it('opens the editor and collapses the card from the header', () => {
        const onOpenEditor = vi.fn();
        const onRemoveVisualization = vi.fn();
        act(() => root.render(
            card({ placement: { id: 1, section: 'visualizations', row: 0, column: 0, width: 2, height: 1 }, onRemoveVisualization, onOpenEditor }),
        ));

        // The card keeps its visualization, the editor opens in an overlay of the board
        act(() => container.querySelector<HTMLButtonElement>('[data-testid="dashboard-card-edit"]')!.click());
        expect(onOpenEditor).toHaveBeenCalledWith(1);
        expect(container.querySelector('[data-testid="visualization"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="content"]')).toBeNull();

        act(() => container.querySelector<HTMLButtonElement>('[data-testid="dashboard-card-renderer-collapsed"]')!.click());
        expect(onRemoveVisualization).toHaveBeenCalledWith(1);
    });

    it('groups run, chart builder, edit and the menu, the menu renames and deletes the script', async () => {
        const onRename = vi.fn();
        const onDelete = vi.fn();
        act(() => root.render(
            card({ onRename, onDelete }),
        ));
        const group = container.querySelector('[role="group"][aria-label="Actions of 1_sales"]')!;
        expect([...group.querySelectorAll('button')].map(b => b.getAttribute('data-testid')))
            .toEqual(['dashboard-card-run', 'dashboard-card-chart-builder', 'dashboard-card-edit', 'dashboard-card-more']);

        const menuItem = (action: string) => document.querySelector<HTMLElement>(`[data-testid="dashboard-card-menu-item"][data-action="${action}"]`)!;
        act(() => container.querySelector<HTMLButtonElement>('[data-testid="dashboard-card-more"]')!.click());
        act(() => menuItem('rename').click());
        await act(() => new Promise(resolve => requestAnimationFrame(() => resolve(null))));
        const input = container.querySelector<HTMLInputElement>('input[aria-label="Script name"]')!;
        expect(document.activeElement).toBe(input);
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'revenue');
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        });
        expect(onRename).toHaveBeenCalledWith(1, 'revenue');
        expect(container.querySelector('input[aria-label="Script name"]')).toBeNull();

        act(() => container.querySelector<HTMLButtonElement>('[data-testid="dashboard-card-more"]')!.click());
        act(() => menuItem('delete').click());
        expect(onDelete).toHaveBeenCalledWith(1);
    });

    it('takes its title from the description of the statement it shows, renames the script by its name', async () => {
        const title = () => container.querySelector('[data-testid="dashboard-card-title"]')?.textContent ?? null;
        const subtitle = () => container.querySelector('[data-testid="dashboard-card-subtitle"]')?.textContent ?? null;
        // Without a description the card is titled by the name of the script
        expect(title()).toBe('1_sales');
        expect(subtitle()).toBeNull();
        const onRename = vi.fn();
        const captioned = { ...script, annotations: { ...script.annotations, caption: { title: 'Revenue', subtitle: 'Last 28 days' } } } as ScriptData;
        act(() => root.render(card({ script: captioned, onRename })));
        expect(title()).toBe('Revenue');
        expect(subtitle()).toBe('Last 28 days');
        // The name of the script stays in the tooltip and in the labels of the actions
        expect(container.querySelector('[data-testid="dashboard-card-title"]')!.parentElement!.getAttribute('title')).toBe('1_sales');
        expect(container.querySelector('[aria-label="Edit 1_sales"]')).not.toBeNull();
        // Rename starts from the name of the script, not from the caption
        act(() => container.querySelector<HTMLButtonElement>('[data-testid="dashboard-card-more"]')!.click());
        act(() => document.querySelector<HTMLElement>('[data-testid="dashboard-card-menu-item"][data-action="rename"]')!.click());
        await act(() => new Promise(resolve => requestAnimationFrame(() => resolve(null))));
        expect(container.querySelector<HTMLInputElement>('input[aria-label="Script name"]')!.value).toBe('1_sales');
    });

    it('switches the renderer and opens the chart builder of a chart', () => {
        const onVisualize = vi.fn();
        const onOpenChart = vi.fn();
        const tableScript = {
            ...script,
            annotations: { visualizeQuery: { renderer: 'table', sql: 'select 1', statementId: 0 } },
        } as ScriptData;
        const render = (shown: ScriptData, queryState: unknown) => act(() => root.render(
            card({ script: shown, query: queryModelOf(queryState as never), onVisualize, onOpenChart }),
        ));
        const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);

        // A table offers the chart and Markdown, the selected renderer does nothing
        const result = new arrow.Schema([new arrow.Field('region', new arrow.Utf8()), new arrow.Field('revenue', new arrow.Float64())]);
        render(tableScript, { queryId: 7, status: QueryExecutionStatus.SUCCEEDED, resultTable: resultTableOf({ schema: result } as never) });
        expect(button('dashboard-card-chart-builder')).toBeNull();
        act(() => button('dashboard-card-renderer-table')!.click());
        expect(onVisualize).not.toHaveBeenCalled();
        // A chart takes the form that the columns of the result suggest, a value per region are ranked bars
        act(() => button('dashboard-card-renderer-chart')!.click());
        expect(onVisualize).toHaveBeenCalledWith(1, 'vegalite', JSON.stringify({
            mark: 'bar',
            encoding: { y: { field: 'region', type: 'nominal', sort: '-x' }, x: { field: 'revenue', type: 'quantitative' } },
        }));
        expect(onOpenChart).not.toHaveBeenCalled();
        act(() => button('dashboard-card-renderer-markdown')!.click());
        expect(onVisualize).toHaveBeenCalledWith(1, 'markdown', markdownTemplate(['region', 'revenue']));

        // Markdown needs a result for its template, a chart without one starts as a bar chart
        render(tableScript, null);
        expect(button('dashboard-card-renderer-markdown')!.disabled).toBe(true);
        act(() => button('dashboard-card-renderer-chart')!.click());
        expect(onVisualize).toHaveBeenLastCalledWith(1, 'vegalite', JSON.stringify(NEW_CHART_SPEC));

        // A chart switches to a table and opens its chart builder
        onOpenChart.mockReset();
        render(script, null);
        act(() => button('dashboard-card-renderer-table')!.click());
        expect(onVisualize).toHaveBeenCalledWith(1, 'table', '');
        act(() => button('dashboard-card-chart-builder')!.click());
        expect(onOpenChart).toHaveBeenCalledWith(1);
    });

    it('switches the renderer from its menu, which a narrow card keeps when it hides the segments', () => {
        const onVisualize = vi.fn();
        const onRemoveVisualization = vi.fn();
        const tableScript = {
            ...script,
            annotations: { visualizeQuery: { renderer: 'table', sql: 'select 1', statementId: 0 } },
        } as ScriptData;
        const result = { schema: { fields: [{ name: 'region' }, { name: 'revenue' }] } };
        act(() => root.render(card({
            script: tableScript,
            query: queryModelOf({ queryId: 7, status: QueryExecutionStatus.SUCCEEDED, resultTable: resultTableOf(result as never) } as never),
            onVisualize,
            onRemoveVisualization,
        })));
        const open = () => act(() => container.querySelector<HTMLButtonElement>('[data-testid="dashboard-card-more"]')!.click());
        const item = (index: number) => document.querySelector<HTMLButtonElement>(`[data-testid="dashboard-card-menu-item"][data-action="renderer-${index}"]`)!;
        open();
        // In the order of the segments, the current one is selected
        expect([0, 1, 2, 3, 4].map(index => item(index).textContent)).toEqual(['Table', 'Chart', 'Markdown', 'KPI', 'Collapsed']);
        expect(item(0).getAttribute('aria-selected')).toBe('true');
        act(() => item(3).click());
        expect(onVisualize).toHaveBeenCalledWith(1, 'kpi', '');
        open();
        act(() => item(4).click());
        expect(onRemoveVisualization).toHaveBeenCalledWith(1);
    });

    it('accepts or rejects a staged change instead of changing the card', () => {
        const acceptDiff = vi.fn(async () => { });
        const rejectDiff = vi.fn(async () => { });
        const onOpenEditor = vi.fn();
        const staged = { ...script, pendingDiff: { priorText: 'select 1', diffBuffer: null } } as unknown as ScriptData;
        act(() => root.render(
            card({ script: staged, model: { acceptDiff, rejectDiff }, onOpenEditor }),
        ));
        const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);

        // The card shows the staged visualization, its renderer waits for the change
        expect(container.querySelector('[data-testid="visualization"]')).not.toBeNull();
        expect(button('dashboard-card-renderer-table')).toBeNull();
        expect(button('dashboard-card-renderer-collapsed')).toBeNull();
        act(() => button('dashboard-card-accept')!.click());
        expect(acceptDiff).toHaveBeenCalledOnce();
        act(() => button('dashboard-card-reject')!.click());
        expect(rejectDiff).toHaveBeenCalledOnce();
        act(() => button('dashboard-card-edit')!.click());
        expect(onOpenEditor).toHaveBeenCalledWith(1);
    });

    it('runs a card without a result, refreshes one with a result and stops a running one', () => {
        const run = vi.fn(async () => { });
        const cancel = vi.fn(async () => { });
        const render = (queryState: unknown, online: boolean, runActive = false) => act(() => root.render(
            card({ query: queryModelOf(queryState as never), online, model: { run, cancel, runActive } }),
        ));
        const button = () => container.querySelector<HTMLButtonElement>('[data-testid="dashboard-card-run"]')!;

        // Without a result the card runs and may read cached results
        render(null, true);
        expect(button().dataset.runAction).toBe('run');
        act(() => button().click());
        expect(run).toHaveBeenLastCalledWith({ refresh: false });

        // With a result it refreshes without them
        render({ queryId: 7, status: QueryExecutionStatus.SUCCEEDED }, true);
        expect(button().dataset.runAction).toBe('refresh');
        act(() => button().click());
        expect(run).toHaveBeenLastCalledWith({ refresh: true });
        // Neither offline nor while a run holds the workbook
        render({ queryId: 7, status: QueryExecutionStatus.SUCCEEDED }, false);
        expect(button().disabled).toBe(true);
        render({ queryId: 7, status: QueryExecutionStatus.SUCCEEDED }, true, true);
        expect(button().disabled).toBe(true);

        // A running card stops, also while the workbook holds the run
        render({ queryId: 7, status: QueryExecutionStatus.RUNNING }, false, true);
        expect(button().dataset.runAction).toBe('stop');
        expect(button().disabled).toBe(false);
        act(() => button().click());
        expect(cancel).toHaveBeenCalledOnce();
    });

    it('uses the query result view for table content and opens the full table from it', () => {
        const onOpenTable = vi.fn();
        const tableScript = {
            ...script,
            annotations: { visualizeQuery: { renderer: 'table', sql: 'select 1', statementId: 0 } },
        } as ScriptData;
        act(() => root.render(
            card({ script: tableScript, onOpenTable }),
        ));

        expect(container.querySelector('[data-testid="output"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="content"]')).toBeNull();
        act(() => container.querySelector<HTMLElement>('[data-testid="output"]')!.click());
        expect(onOpenTable).toHaveBeenCalledWith(1);
    });

    describe('without a visualization', () => {
        const plainScript = {
            ...script,
            annotations: { visualizeQuery: null, lastStatementIsQuery: true },
        } as unknown as ScriptData;
        const callbacks = { onVisualize: vi.fn(), onOpenChart: vi.fn(), onRemoveVisualization: vi.fn(), onOpenEditor: vi.fn(), onOpenTable: vi.fn() };

        function renderCollapsed(shown: ScriptData, queryState: unknown) {
            act(() => root.render(
                card({ script: shown, query: queryModelOf(queryState as never), placement: { id: 1, section: 'scripts', row: 0, column: 0, width: 6, height: 1 }, online: false, ...callbacks }),
            ));
        }
        const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;

        beforeEach(() => {
            callbacks.onVisualize.mockReset();
            callbacks.onOpenChart.mockReset();
            callbacks.onOpenEditor.mockReset();
            callbacks.onRemoveVisualization.mockReset();
        });

        it('collapses to its header with the renderers and an editor', () => {
            const result = new arrow.Schema([
                new arrow.Field('region', new arrow.Utf8()),
                new arrow.Field('revenue', new arrow.Float64()),
                new arrow.Field('year', new arrow.DateDay()),
            ]);
            renderCollapsed(plainScript, { queryId: 7, status: QueryExecutionStatus.SUCCEEDED, resultTable: resultTableOf({ schema: result } as never) });
            expect(container.querySelector('[data-testid="output"]')).toBeNull();
            // An offline card does not run
            expect(button('dashboard-card-run').disabled).toBe(true);
            // The collapsed segment is selected, selecting it again changes nothing
            act(() => button('dashboard-card-renderer-collapsed').click());
            expect(callbacks.onRemoveVisualization).not.toHaveBeenCalled();

            act(() => button('dashboard-card-renderer-table').click());
            expect(callbacks.onVisualize).toHaveBeenCalledWith(1, 'table', '');
            act(() => button('dashboard-card-renderer-markdown').click());
            expect(callbacks.onVisualize).toHaveBeenCalledWith(1, 'markdown', markdownTemplate(['region', 'revenue', 'year']));
            // A value over time is a line, a series per region
            act(() => button('dashboard-card-renderer-chart').click());
            expect(callbacks.onVisualize).toHaveBeenCalledWith(1, 'vegalite', JSON.stringify({
                mark: 'line',
                encoding: {
                    x: { field: 'year', type: 'temporal' },
                    y: { field: 'revenue', type: 'quantitative' },
                    color: { field: 'region', type: 'nominal' },
                },
            }));
            // A KPI card starts with the defaults of its tag
            act(() => button('dashboard-card-renderer-kpi').click());
            expect(callbacks.onVisualize).toHaveBeenCalledWith(1, 'kpi', '');
            act(() => button('dashboard-card-edit').click());
            expect(callbacks.onOpenEditor).toHaveBeenCalledWith(1);
        });

        it('needs a result for a Markdown template', () => {
            renderCollapsed(plainScript, null);
            expect(button('dashboard-card-renderer-table').disabled).toBe(false);
            expect(button('dashboard-card-renderer-markdown').disabled).toBe(true);
        });

        it('visualizes only a query', () => {
            const ddl = { ...plainScript, annotations: { visualizeQuery: null, lastStatementIsQuery: false } } as unknown as ScriptData;
            renderCollapsed(ddl, null);
            expect(button('dashboard-card-renderer-table').disabled).toBe(true);
            expect(button('dashboard-card-renderer-chart').disabled).toBe(true);
            expect(button('dashboard-card-renderer-markdown').disabled).toBe(true);
            expect(button('dashboard-card-renderer-kpi').disabled).toBe(true);
            expect(button('dashboard-card-edit').disabled).toBe(false);
        });
    });
});
