import type { View } from 'vega';
import type { TopLevelSpec } from 'vega-lite';
import { afterEach, describe, expect, it } from 'vitest';

import { createChartConfig, LIGHT_CHART_COLORS, withChartLook, withCrosshair, withViewEncodings } from '@akohn/dashql/platform/workbook/chart_config';

import { loadVega } from './vegalite_loader.js';
import { injectVegaLiteCrossFilter, MASK_ROW_ID_FIELD } from './vegalite_crossfilter.js';

const DAY_1 = Date.UTC(2024, 0, 1);
const DAY_2 = Date.UTC(2024, 0, 2);
// The rows of a result as the chart gets them, dates as ISO strings (arrowTableToRows)
const ROWS = [
    { _rownum: 0, day: new Date(DAY_1).toISOString(), region: 'North', revenue: 12_500 },
    { _rownum: 1, day: new Date(DAY_1).toISOString(), region: 'South', revenue: 800 },
    { _rownum: 2, day: new Date(DAY_2).toISOString(), region: 'North', revenue: 40_000 },
    { _rownum: 3, day: new Date(DAY_2).toISOString(), region: 'South', revenue: 950.5 },
];

const SPEC = {
    mark: 'line',
    encoding: {
        x: { field: 'day', type: 'temporal' },
        y: { field: 'revenue', type: 'quantitative' },
        color: { field: 'region', type: 'nominal' },
    },
} as TopLevelSpec;

/// The texts of the labels of the axes of a view
function axisLabels(view: View): string[] {
    const labels: string[] = [];
    const visit = (node: unknown) => {
        const scene = node as { role?: string; items?: unknown[] };
        if (scene.role === 'axis-label') {
            for (const label of scene.items ?? []) labels.push(String((label as { text?: unknown }).text));
            return;
        }
        for (const child of scene.items ?? []) visit(child);
    };
    visit((view.scenegraph() as unknown as { root: unknown }).root);
    return labels;
}

describe('the crosshair and the numbers of charts', () => {
    const elements: HTMLElement[] = [];
    const views: View[] = [];
    afterEach(() => {
        for (const view of views.splice(0)) view.finalize();
        for (const element of elements.splice(0)) element.remove();
    });

    it('lists every series at the x of the pointer under the CSP interpreter, also with a cross filter', async () => {
        const { vega, vegaLite, expressionInterpreter } = await loadVega();
        // The chart of the app: the cross filter, then the crosshair, like VegaLiteView
        const binding = injectVegaLiteCrossFilter(SPEC, '_rownum', Object.keys(ROWS[0]));
        const runtimeSpec = { ...withViewEncodings(withCrosshair(withChartLook(binding.spec), ROWS)), width: 300, height: 200 } as TopLevelSpec;
        const config = createChartConfig(LIGHT_CHART_COLORS, 'sans-serif');
        const compiled = vegaLite.compile(runtimeSpec, { config }).spec;

        const element = document.createElement('div');
        document.body.appendChild(element);
        elements.push(element);
        const view = new vega.View(vega.parse(compiled, undefined, { ast: true }), {
            renderer: 'canvas',
            container: element,
            expr: expressionInterpreter,
        });
        views.push(view);
        let readout: unknown = null;
        view.tooltip((_handler, _event, _item, value: unknown) => { readout = value; });
        view.data(binding.sourceDatasetName, ROWS);
        await view.runAsync();

        // An axis that reaches ten thousand writes all its numbers compact
        const labels = axisLabels(view);
        expect(labels).toEqual(expect.arrayContaining(['0', '10K', '40K']));
        expect(labels.filter(label => label.includes(','))).toEqual([]);

        // The pointer at the second day reads every series there
        const canvas = element.querySelector('canvas')!;
        const point = () => {
            const bounds = canvas.getBoundingClientRect();
            const [left, top] = view.origin();
            const x = (view.scale('x') as (value: number) => number)(DAY_2);
            return { clientX: bounds.left + left + x - 2, clientY: bounds.top + top + 100, bubbles: true };
        };
        canvas.dispatchEvent(new PointerEvent('pointermove', point()));
        await view.runAsync();
        // The day is in the time zone of the browser
        expect(readout).toEqual({ day: expect.any(String), North: '40,000', South: '950.5' });

        // A cross filter on the rows of the south leaves the north out
        view.data(binding.maskDatasetName!, [1, 3].map(id => ({ [MASK_ROW_ID_FIELD]: id, [binding.maskSelectedFieldName!]: true })));
        view.signal(binding.maskActiveSignalName!, true);
        await view.runAsync();
        canvas.dispatchEvent(new PointerEvent('pointerout', point()));
        canvas.dispatchEvent(new PointerEvent('pointermove', point()));
        await view.runAsync();
        expect(readout).toEqual({ day: expect.any(String), South: '950.5' });
    });
});
