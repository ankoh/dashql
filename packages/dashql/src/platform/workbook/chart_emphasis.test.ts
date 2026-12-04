import * as vegaLite from 'vega-lite';
import type { TopLevelSpec } from 'vega-lite';

import { LIGHT_CHART_COLORS, withChartLook, withCrosshair } from './chart_config.js';
import { EMPHASIS_OTHER, withEmphasis } from './chart_emphasis.js';

const COLORS = LIGHT_CHART_COLORS;
const [FIRST, SECOND] = COLORS.categorical;
const GRAY = COLORS.muted;

const ROWS = [
    { day: '2024-01-01', region: 'North', revenue: 10, is_top: false },
    { day: '2024-01-01', region: 'EMEA', revenue: 20, is_top: true },
    { day: '2024-01-01', region: 'South', revenue: 30, is_top: false },
    { day: '2024-01-02', region: 'North', revenue: 15, is_top: false },
    { day: '2024-01-02', region: 'EMEA', revenue: 25, is_top: true },
    { day: '2024-01-02', region: 'South', revenue: 35, is_top: false },
];

const LINES = {
    mark: 'line',
    encoding: {
        x: { field: 'day', type: 'temporal' },
        y: { field: 'revenue', type: 'quantitative' },
        color: { field: 'region', type: 'nominal', sort: 'descending' },
    },
};

const BARS = {
    mark: 'bar',
    encoding: {
        y: { field: 'region', type: 'nominal', sort: '-x' },
        x: { field: 'revenue', type: 'quantitative', aggregate: 'sum' },
    },
};

/// The spec compiles without warnings
function expectCompiles(spec: unknown): void {
    const warnings: unknown[] = [];
    const logger = {
        level: () => logger,
        error: (...message: unknown[]) => { warnings.push(message); return logger; },
        warn: (...message: unknown[]) => { warnings.push(message); return logger; },
        info: () => logger,
        debug: () => logger,
    };
    vegaLite.compile({ ...(spec as object), data: { values: ROWS } } as TopLevelSpec, { logger });
    expect(warnings).toEqual([]);
}

describe('the emphasis of charts', () => {
    it('grays the series that the column does not mark and draws the highlighted ones above them', () => {
        const spec = withEmphasis(LINES, ROWS, 'is_top', COLORS) as Record<string, unknown>;
        const color = {
            field: 'region',
            type: 'nominal',
            scale: { domain: ['EMEA', 'North', 'South', EMPHASIS_OTHER], range: [FIRST, GRAY, GRAY, GRAY] },
            legend: { values: ['EMEA', EMPHASIS_OTHER] },
        };
        const encoding = { ...LINES.encoding, color };
        const test = 'indexof(["EMEA"], datum["region"]) >= 0';
        expect(spec).toEqual({
            layer: [
                { mark: 'line', encoding, transform: [{ filter: `!(${test})` }] },
                { mark: 'line', encoding, transform: [{ filter: test }] },
            ],
        });
        expectCompiles(spec);
        // The script keeps its spec
        expect(LINES.encoding.color).toEqual({ field: 'region', type: 'nominal', sort: 'descending' });
    });

    it('gives the highlighted series the categorical colors in order', () => {
        const rows = ROWS.map(row => ({ ...row, is_top: row.region !== 'North' }));
        const spec = withEmphasis({ ...LINES, mark: 'area' }, rows, 'is_top', COLORS) as unknown as { encoding: { color: { scale: unknown } } };
        // An area keeps its stack in one layer
        expect(spec.encoding.color.scale).toEqual({ domain: ['EMEA', 'South', 'North', EMPHASIS_OTHER], range: [FIRST, SECOND, GRAY, GRAY] });
        expectCompiles(spec);
    });

    it('colors the highlighted bars of a category without a legend', () => {
        const spec = withEmphasis(BARS, ROWS, 'is_top', COLORS) as { encoding: Record<string, unknown> };
        expect(spec.encoding.color).toEqual({
            condition: { test: 'indexof(["EMEA"], datum["region"]) >= 0', value: COLORS.primary },
            value: GRAY,
        });
        expectCompiles(spec);
    });

    it('acts on the view of the crosshair and leaves its rule as it is', () => {
        const crosshair = withCrosshair(withChartLook(LINES), ROWS) as unknown as { layer: Record<string, unknown>[] };
        expect(crosshair.layer).toHaveLength(2);
        const spec = withEmphasis(crosshair, ROWS, 'is_top', COLORS) as { layer: Record<string, unknown>[] };
        expect(spec.layer).toHaveLength(3);
        expect(spec.layer.map(layer => layer.transform)).toEqual([
            [{ filter: '!(indexof(["EMEA"], datum["region"]) >= 0)' }],
            [{ filter: 'indexof(["EMEA"], datum["region"]) >= 0' }],
            crosshair.layer[1].transform,
        ]);
        expect(spec.layer[2]).toBe(crosshair.layer[1]);
        expectCompiles(spec);
    });

    it('keeps one layer for a view with selections', () => {
        const spec = { ...LINES, params: [{ name: 'brush', select: 'interval' }] };
        const emphasized = withEmphasis(spec, ROWS, 'is_top', COLORS) as Record<string, unknown>;
        expect(emphasized.layer).toBeUndefined();
        expect((emphasized.encoding as { color: { scale: unknown } }).color.scale).toEqual({
            domain: ['EMEA', 'North', 'South', EMPHASIS_OTHER],
            range: [FIRST, GRAY, GRAY, GRAY],
        });
    });

    it('returns the spec itself when there is nothing to emphasize', () => {
        // No column, an unknown column, no highlighted row and only highlighted rows
        expect(withEmphasis(LINES, ROWS, null, COLORS)).toBe(LINES);
        expect(withEmphasis(LINES, ROWS, 'nope', COLORS)).toBe(LINES);
        expect(withEmphasis(LINES, ROWS.map(row => ({ ...row, is_top: false })), 'is_top', COLORS)).toBe(LINES);
        expect(withEmphasis(LINES, ROWS.map(row => ({ ...row, is_top: true })), 'is_top', COLORS)).toBe(LINES);
        // A single line has no series to gray, a scatter of numbers no category
        const line = { mark: 'line', encoding: { x: LINES.encoding.x, y: LINES.encoding.y } };
        expect(withEmphasis(line, ROWS, 'is_top', COLORS)).toBe(line);
        const points = { mark: 'point', encoding: { x: LINES.encoding.y, y: LINES.encoding.y } };
        expect(withEmphasis(points, ROWS, 'is_top', COLORS)).toBe(points);
        // Composed views, facets, an aggregated color and a color with a condition
        const concat = { hconcat: [LINES, BARS] };
        expect(withEmphasis(concat, ROWS, 'is_top', COLORS)).toBe(concat);
        const facet = { ...LINES, encoding: { ...LINES.encoding, row: { field: 'region', type: 'nominal' } } };
        expect(withEmphasis(facet, ROWS, 'is_top', COLORS)).toBe(facet);
        const aggregated = { ...BARS, encoding: { ...BARS.encoding, color: { field: 'region', type: 'nominal', aggregate: 'count' } } };
        expect(withEmphasis(aggregated, ROWS, 'is_top', COLORS)).toBe(aggregated);
        const conditional = { ...BARS, encoding: { ...BARS.encoding, color: { condition: { param: 'p', value: 'red' }, value: 'gray' } } };
        expect(withEmphasis(conditional, ROWS, 'is_top', COLORS)).toBe(conditional);
        // More highlighted series than colors
        const many = Array.from({ length: COLORS.categorical.length + 2 }, (_, i) => ({ region: `r${i}`, revenue: i, day: '2024-01-01', is_top: i > 0 }));
        expect(withEmphasis(LINES, many, 'is_top', COLORS)).toBe(LINES);
    });

    it('keeps a legend that the chart hides', () => {
        const hidden = { ...LINES, mark: 'point', encoding: { ...LINES.encoding, color: { ...LINES.encoding.color, legend: null } } };
        const spec = withEmphasis(hidden, ROWS, 'is_top', COLORS) as { encoding: { color: { legend: unknown } } };
        expect(spec.encoding.color.legend).toBeNull();
    });
});
