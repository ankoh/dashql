import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { EditorView } from '@codemirror/view';
import type { TopLevelSpec } from 'vega-lite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LoggerProvider } from '../../host/logger_provider.js';
import { QueryExecutionStatus } from '@akohn/dashql/platform/query/query_execution_state';
import type { ResolvedVisualizeQuery } from '@akohn/dashql/platform/workbook/script_types';
import { authoredChartSpec, ChartBuilderOverlay, type ChartBuilderOverlayDependencies } from './chart_builder_overlay.js';
import { NEW_CHART_SPEC } from './chart_spec_paths.js';
import { tableFromArrays } from '@akohn/dashql/platform/testing/arrow_fixtures';
import { fakeQueryModel } from '@akohn/dashql-react/testing/fake_models';

vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

/// The preview renders the spec it gets as text, Vega needs a computation registry
const dependencies: ChartBuilderOverlayDependencies = {
    VegaLiteView: (props => <pre data-testid="chart-preview-spec">{JSON.stringify(props.vegaLiteSpec)}</pre>) as ChartBuilderOverlayDependencies['VegaLiteView'],
};

function vegaLite(spec: Record<string, unknown>): ResolvedVisualizeQuery {
    return {
        renderer: 'vegalite',
        sql: 'select 1',
        statementId: 0,
        vegaLiteSpec: { $schema: 'https://vega.github.io/schema/vega-lite/v6.json', data: { $sql: 'select 1' }, ...spec } as unknown as TopLevelSpec,
    };
}

describe('ChartBuilderOverlay', () => {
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

    function render(props: Partial<React.ComponentProps<typeof ChartBuilderOverlay>> & { onChange: (spec: string) => void }) {
        act(() => root.render(
            <LoggerProvider>
                <ChartBuilderOverlay
                    scriptName="sales"
                    visualizeQuery={null}
                    model={null}
                    onClose={vi.fn()}
                    dependencies={dependencies}
                    {...props}
                />
            </LoggerProvider>,
        ));
    }

    const byTestId = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

    function pick(triggerTestId: string, value: string) {
        act(() => byTestId(triggerTestId)!.click());
        const option = document.querySelector(`[role="option"][data-item="${CSS.escape(value)}"]`) as HTMLButtonElement | null;
        expect(option).not.toBeNull();
        act(() => option!.click());
    }

    it('strips the schema and the data of the compiled spec', () => {
        expect(authoredChartSpec(vegaLite({ mark: 'point' }), NEW_CHART_SPEC)).toEqual({ mark: 'point' });
        // A script without a chart starts with the new chart
        expect(authoredChartSpec(null, { mark: 'line' })).toEqual({ mark: 'line' });
    });

    it('sends every builder edit to the script', () => {
        const onChange = vi.fn();
        render({ onChange, visualizeQuery: vegaLite({ mark: 'bar', encoding: { x: { field: 'region', type: 'nominal', axis: { labelAngle: 0 } } } }) });
        expect(byTestId('chart-builder')).not.toBeNull();
        expect(byTestId('chart-preview')?.textContent).toContain('Run the query');

        act(() => byTestId('chart-mark-line')!.click());
        expect(byTestId('chart-mark-line')?.getAttribute('aria-pressed')).toBe('true');
        expect(JSON.parse(onChange.mock.lastCall![0])).toEqual({
            mark: 'line',
            encoding: { x: { field: 'region', type: 'nominal', axis: { labelAngle: 0 } } },
        });

        pick('chart-channel-y-field', '\u001fcount');
        expect(JSON.parse(onChange.mock.lastCall![0]).encoding.y).toEqual({ aggregate: 'count', type: 'quantitative' });

        act(() => byTestId('chart-channel-x-remove')!.click());
        expect(JSON.parse(onChange.mock.lastCall![0]).encoding).toEqual({ x: { axis: { labelAngle: 0 } }, y: { aggregate: 'count', type: 'quantitative' } });
    });

    it('lists the columns of the result in the field dropdown', () => {
        const onChange = vi.fn();
        const resultTable = tableFromArrays({ region: ['a', 'b'], revenue: Float64Array.from([1, 2]) });
        const model = fakeQueryModel({ queryId: 1, status: QueryExecutionStatus.SUCCEEDED }, { result: resultTable });
        render({ onChange, model });
        expect(Array.from(document.querySelectorAll('[data-testid="chart-column"]')).map(c => c.textContent)).toEqual(['Nregion', 'Qrevenue']);
        // A new chart starts with the form that the result suggests, a value per region are ranked bars
        expect(JSON.parse(byTestId('chart-preview-spec')!.textContent!)).toEqual({
            $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
            mark: 'bar',
            encoding: { y: { field: 'region', type: 'nominal', sort: '-x' }, x: { field: 'revenue', type: 'quantitative' } },
        });
        expect(onChange).not.toHaveBeenCalled();
        pick('chart-channel-color-field', 'region');
        expect(JSON.parse(onChange.mock.lastCall![0]).encoding.color).toEqual({ field: 'region', type: 'nominal' });
        // The preview shows the edited spec
        expect(JSON.parse(byTestId('chart-preview-spec')!.textContent!)).toMatchObject({ mark: 'bar', encoding: { color: { field: 'region' } } });
    });

    it('shows the spec as JSON and sends valid edits to the script', () => {
        const onChange = vi.fn();
        render({ onChange, visualizeQuery: vegaLite({ mark: 'point' }) });
        act(() => byTestId('chart-mode-json')!.click());
        const editor = byTestId('chart-json-editor')!.querySelector('.cm-editor') as HTMLElement;
        const view = EditorView.findFromDOM(editor)!;
        expect(JSON.parse(view.state.doc.toString())).toEqual({ mark: 'point' });

        act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '{"mark": "area"' } }));
        expect(onChange).not.toHaveBeenCalled();
        expect(byTestId('chart-json-error')).not.toBeNull();

        act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '{"mark": "area"}' } }));
        expect(onChange).toHaveBeenLastCalledWith('{"mark":"area"}');
        expect(byTestId('chart-json-error')).toBeNull();

        // The builder shows the edit of the JSON
        act(() => byTestId('chart-mode-builder')!.click());
        expect(byTestId('chart-mark-area')?.getAttribute('aria-pressed')).toBe('true');
    });

    it('focuses the dialog instead of its first button', () => {
        render({ onChange: vi.fn() });
        expect(document.activeElement).toBe(byTestId('chart-builder-overlay'));
    });

    it('edits the selected layer of a layered chart', () => {
        const onChange = vi.fn();
        render({ onChange, visualizeQuery: vegaLite({ title: 't', layer: [{ mark: 'bar' }, { mark: 'rule', encoding: { y: { field: 'v', type: 'quantitative' } } }] }) });
        expect(byTestId('chart-builder-unsupported')).toBeNull();
        expect(byTestId('chart-layer-0')?.getAttribute('aria-pressed')).toBe('true');
        expect(byTestId('chart-mark-bar')?.getAttribute('aria-pressed')).toBe('true');

        // The mark and the encoding show the selected layer
        act(() => byTestId('chart-layer-1')!.click());
        expect(byTestId('chart-mark-rule')?.getAttribute('aria-pressed')).toBe('true');
        expect(byTestId('chart-channel-y-field')?.textContent).toContain('v');
        act(() => byTestId('chart-mark-line')!.click());
        expect(JSON.parse(onChange.mock.lastCall![0])).toEqual({
            title: 't',
            layer: [{ mark: 'bar' }, { mark: 'line', encoding: { y: { field: 'v', type: 'quantitative' } } }],
        });
        expect(byTestId('chart-layer-1')?.textContent).toContain('line');
    });

    it('opens the collapsed view settings of the chart', () => {
        const onChange = vi.fn();
        render({ onChange, visualizeQuery: vegaLite({ mark: 'bar', title: 'Revenue' }) });
        const toggle = byTestId('chart-view-toggle')!;
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(byTestId('chart-title')).toBeNull();
        // Collapsed, the heading shows the title
        expect(toggle.textContent).toContain('Revenue');

        act(() => toggle.click());
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        expect((byTestId('chart-title') as HTMLInputElement).value).toBe('Revenue');
    });

    it('picks a time unit with a step for a temporal field', () => {
        const onChange = vi.fn();
        render({ onChange, visualizeQuery: vegaLite({ mark: 'bar', encoding: { x: { field: 'ts', type: 'temporal' } } }) });
        act(() => (document.querySelector('[aria-label="Show the options of x"]') as HTMLButtonElement).click());
        expect(byTestId('chart-channel-x-time-step')).toBeNull();

        pick('chart-channel-x-time-unit', 'yearmonthdatehours');
        expect(JSON.parse(onChange.mock.lastCall![0]).encoding.x).toEqual({ field: 'ts', type: 'temporal', timeUnit: 'yearmonthdatehours' });

        const step = byTestId('chart-channel-x-time-step') as HTMLInputElement;
        const setStep = (value: string) => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(step, value);
            step.dispatchEvent(new Event('input', { bubbles: true }));
        };
        act(() => setStep('6'));
        expect(JSON.parse(onChange.mock.lastCall![0]).encoding.x.timeUnit).toEqual({ unit: 'yearmonthdatehours', step: 6 });
        // A new unit keeps the step, text that is no number is ignored
        pick('chart-channel-x-time-unit', 'minutes');
        expect(JSON.parse(onChange.mock.lastCall![0]).encoding.x.timeUnit).toEqual({ unit: 'minutes', step: 6 });
        const calls = onChange.mock.calls.length;
        act(() => setStep('6x'));
        expect(onChange.mock.calls.length).toBe(calls);
        act(() => setStep(''));
        expect(JSON.parse(onChange.mock.lastCall![0]).encoding.x.timeUnit).toBe('minutes');
    });

    it('adds and removes layers', () => {
        const onChange = vi.fn();
        render({ onChange, visualizeQuery: vegaLite({ mark: 'bar', encoding: { x: { field: 'region', type: 'nominal' } } }) });
        expect(byTestId('chart-layer-remove')).toBeNull();

        // A new layer shares x and is selected
        act(() => byTestId('chart-layer-add')!.click());
        expect(JSON.parse(onChange.mock.lastCall![0])).toEqual({
            layer: [
                { mark: 'bar', encoding: { x: { field: 'region', type: 'nominal' } } },
                { mark: 'line', encoding: { x: { field: 'region', type: 'nominal' } } },
            ],
        });
        expect(byTestId('chart-layer-1')?.getAttribute('aria-pressed')).toBe('true');
        expect(byTestId('chart-mark-line')?.getAttribute('aria-pressed')).toBe('true');

        // Removing the layer restores the single view
        act(() => byTestId('chart-layer-remove')!.click());
        expect(JSON.parse(onChange.mock.lastCall![0])).toEqual({ mark: 'bar', encoding: { x: { field: 'region', type: 'nominal' } } });
        expect(byTestId('chart-layer-1')).toBeNull();
        expect(byTestId('chart-mark-bar')?.getAttribute('aria-pressed')).toBe('true');
    });

    it('moves an encoding that the layers share into the layers and stages the move', () => {
        const onChange = vi.fn();
        const shared = {
            encoding: { x: { field: 'vol', type: 'quantitative' } },
            layer: [{ mark: 'rule', encoding: { x: null, y: { datum: 0 } } }, { mark: 'point' }],
        };
        const inlined = { layer: [{ mark: 'rule', encoding: { y: { datum: 0 } } }, { mark: 'point', encoding: { x: { field: 'vol', type: 'quantitative' } } }] };
        render({ onChange, visualizeQuery: vegaLite(shared) });
        expect(byTestId('chart-builder-unsupported')).toBeNull();
        expect(onChange).toHaveBeenCalledTimes(1);
        expect(JSON.parse(onChange.mock.lastCall![0])).toEqual(inlined);

        // A shared encoding typed in the JSON moves once the builder shows the spec
        act(() => byTestId('chart-mode-json')!.click());
        const view = EditorView.findFromDOM(byTestId('chart-json-editor')!.querySelector('.cm-editor') as HTMLElement)!;
        act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: JSON.stringify(shared) } }));
        expect(JSON.parse(onChange.mock.lastCall![0])).toEqual(shared);
        act(() => byTestId('chart-mode-builder')!.click());
        expect(JSON.parse(onChange.mock.lastCall![0])).toEqual(inlined);
        expect(byTestId('chart-builder')).not.toBeNull();
    });

    it('sends composed views to the JSON', () => {
        render({ onChange: vi.fn(), visualizeQuery: vegaLite({ hconcat: [{ mark: 'bar' }, { mark: 'rule' }] }) });
        expect(byTestId('chart-builder-unsupported')).not.toBeNull();
        act(() => (byTestId('chart-builder-unsupported')!.querySelector('button') as HTMLButtonElement).click());
        expect(byTestId('chart-json-editor')).not.toBeNull();
    });
});
