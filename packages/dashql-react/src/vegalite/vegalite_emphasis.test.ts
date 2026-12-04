import type { View } from 'vega';
import type { TopLevelSpec } from 'vega-lite';
import { afterEach, describe, expect, it } from 'vitest';

import { createChartConfig, LIGHT_CHART_COLORS, withChartLook, withCrosshair, withViewEncodings } from '@akohn/dashql/platform/workbook/chart_config';
import { EMPHASIS_OTHER, withEmphasis } from '@akohn/dashql/platform/workbook/chart_emphasis';

import { loadVega } from './vegalite_loader.js';
import { injectVegaLiteCrossFilter } from './vegalite_crossfilter.js';

const COLORS = LIGHT_CHART_COLORS;
const DAY_1 = Date.UTC(2024, 0, 1);
const DAY_2 = Date.UTC(2024, 0, 2);
// The rows of a result as the chart gets them, the regions in an order that would draw EMEA first
const ROWS = ['EMEA', 'North', 'South'].flatMap((region, i) => [DAY_1, DAY_2].map((day, j) => ({
    _rownum: 2 * i + j,
    day: new Date(day).toISOString(),
    region,
    revenue: 100 * (i + 1) + j,
    is_emea: region === 'EMEA',
})));

const LINES = {
    mark: 'line',
    encoding: {
        x: { field: 'day', type: 'temporal' },
        y: { field: 'revenue', type: 'quantitative' },
        color: { field: 'region', type: 'nominal' },
    },
} as TopLevelSpec;

const BARS = {
    mark: 'bar',
    encoding: {
        y: { field: 'region', type: 'nominal', sort: '-x' },
        x: { field: 'revenue', type: 'quantitative', aggregate: 'sum' },
    },
} as TopLevelSpec;

interface SceneNode {
    marktype?: string;
    role?: string;
    items?: SceneNode[];
    datum?: Record<string, unknown>;
    fill?: string;
    stroke?: string;
    text?: unknown;
}

/// The items of the scenegraph of a view in the order they are drawn
function sceneItems(view: View): { marktype: string; role: string; item: SceneNode }[] {
    const out: { marktype: string; role: string; item: SceneNode }[] = [];
    const visit = (scene: SceneNode) => {
        for (const item of scene.items ?? []) {
            if (scene.marktype != null) out.push({ marktype: scene.marktype, role: scene.role ?? '', item });
            visit(item);
        }
    };
    visit((view.scenegraph() as unknown as { root: SceneNode }).root);
    return out;
}

describe('the emphasis of charts', () => {
    const elements: HTMLElement[] = [];
    const views: View[] = [];
    afterEach(() => {
        for (const view of views.splice(0)) view.finalize();
        for (const element of elements.splice(0)) element.remove();
    });

    /// Render a runtime spec of the app with the CSP expression interpreter
    async function render(spec: TopLevelSpec, datasetName: string): Promise<{ view: View; element: HTMLElement }> {
        const { vega, vegaLite, expressionInterpreter } = await loadVega();
        const compiled = vegaLite.compile({ ...spec, width: 300, height: 200 } as TopLevelSpec, { config: createChartConfig(COLORS, 'sans-serif') }).spec;
        const element = document.createElement('div');
        document.body.appendChild(element);
        elements.push(element);
        const view = new vega.View(vega.parse(compiled, undefined, { ast: true }), {
            renderer: 'canvas',
            container: element,
            expr: expressionInterpreter,
        });
        views.push(view);
        view.data(datasetName, ROWS);
        await view.runAsync();
        return { view, element };
    }

    it('draws the highlighted series in color above the gray ones, the crosshair still reads every series', async () => {
        // The chart of the app: the cross filter, the look, the crosshair, then the emphasis, like VegaLiteView
        const binding = injectVegaLiteCrossFilter(LINES, '_rownum', Object.keys(ROWS[0]));
        const spec = withEmphasis(withViewEncodings(withCrosshair(withChartLook(binding.spec), ROWS)), ROWS, 'is_emea', COLORS);
        const { view, element } = await render(spec, binding.sourceDatasetName);
        let readout: unknown = null;
        view.tooltip((_handler, _event, _item, value: unknown) => { readout = value; });

        // Every series is a line of its own, EMEA in the first color and drawn last, the others gray
        const lines = sceneItems(view).filter(entry => entry.marktype === 'line' && entry.item.datum != null);
        const strokes = lines.map(({ item }): [unknown, unknown] => [item.datum!.region, item.stroke]);
        expect(new Map(strokes)).toEqual(new Map([['EMEA', COLORS.categorical[0]], ['North', COLORS.muted], ['South', COLORS.muted]]));
        expect(strokes[strokes.length - 1][0]).toBe('EMEA');

        // The legend lists EMEA and the gray rest
        const labels = sceneItems(view).filter(entry => entry.role === 'legend-label').map(entry => entry.item.text);
        expect(labels).toEqual(['EMEA', EMPHASIS_OTHER]);
        const symbols = sceneItems(view).filter(entry => entry.role === 'legend-symbol').map(entry => entry.item.stroke);
        expect(symbols).toEqual([COLORS.categorical[0], COLORS.muted]);

        // The pointer at the second day reads every series there
        const canvas = element.querySelector('canvas')!;
        const bounds = canvas.getBoundingClientRect();
        const [left, top] = view.origin();
        const x = (view.scale('x') as (value: number) => number)(DAY_2);
        canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: bounds.left + left + x - 2, clientY: bounds.top + top + 100, bubbles: true }));
        await view.runAsync();
        expect(readout).toEqual({ day: expect.any(String), EMEA: '101', North: '201', South: '301' });
    });

    it('colors the highlighted bar and grays the others without a legend', async () => {
        const binding = injectVegaLiteCrossFilter(BARS, '_rownum', Object.keys(ROWS[0]));
        const spec = withEmphasis(withViewEncodings(withChartLook(binding.spec)), ROWS, 'is_emea', COLORS);
        const { view } = await render(spec, binding.sourceDatasetName);
        const bars = sceneItems(view).filter(entry => entry.marktype === 'rect' && entry.item.datum?.region != null);
        expect(new Map(bars.map(({ item }) => [item.datum!.region, item.fill]))).toEqual(new Map([
            ['EMEA', COLORS.primary],
            ['North', COLORS.muted],
            ['South', COLORS.muted],
        ]));
        expect(sceneItems(view).filter(entry => entry.role === 'legend-label')).toEqual([]);
    });
});
