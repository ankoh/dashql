import * as vegaLite from 'vega-lite';

import {
    CHART_FORMAT_FUNCTIONS,
    chartSpecProblems,
    compileProblems,
    createChartConfig,
    CROSSHAIR_MAX_SERIES,
    formatAxisNumber,
    formatTimeAxis,
    LIGHT_CHART_COLORS,
    withChartLook,
    withCrosshair,
    withViewEncodings,
    type VegaLiteCompile,
} from './chart_config.js';

const compile = vegaLite.compile as unknown as VegaLiteCompile;

describe('the charts of scripts', () => {
    it('finds no problems in a chart whose fields are columns of the result', () => {
        const spec = { mark: 'bar', encoding: { x: { field: 'region', type: 'nominal' }, y: { field: 'revenue', type: 'quantitative' } } };
        expect(compileProblems(compile, spec)).toEqual([]);
        expect(chartSpecProblems(spec, ['region', 'revenue'])).toEqual([]);
        // Without a result only the sizes are checked
        expect(chartSpecProblems(spec, null)).toEqual([]);
    });

    it('names the fields that the result lacks, also in layers and conditions', () => {
        const spec = {
            layer: [
                { mark: 'line', encoding: { x: { field: 'day', type: 'temporal' }, y: { field: 'total', type: 'quantitative' } } },
                { mark: 'point', encoding: { color: { condition: { param: 'p', field: 'region' }, value: 'grey' } } },
            ],
        };
        expect(chartSpecProblems(spec, ['day', 'amount'])).toEqual([
            'the field "total" is no column of the result, its columns are day, amount',
            'the field "region" is no column of the result, its columns are day, amount',
        ]);
    });

    it('takes the fields that transforms make and the nested fields of a column', () => {
        const spec = {
            transform: [{ calculate: 'datum.amount * 2', as: 'double' }, { aggregate: [{ op: 'sum', field: 'amount', as: 'sum_amount' }], groupby: ['region'] }],
            mark: 'bar',
            encoding: { x: { field: 'region' }, y: { field: 'sum_amount' }, color: { field: 'double' }, tooltip: [{ field: 'address.city' }] },
        };
        expect(chartSpecProblems(spec, ['region', 'amount', 'address'])).toEqual([]);
    });

    it('leaves the size to DashQL', () => {
        const spec = { mark: 'bar', width: 400, autosize: 'fit', encoding: {} };
        expect(chartSpecProblems(spec, [])).toEqual(['leave the size to DashQL, it fits every chart to its card: remove width, autosize']);
    });

    it('reports what Vega-Lite does not compile', () => {
        expect(compileProblems(compile, { mark: 'bar', encoding: { x: { field: 'a', type: 'nominal', aggregate: 'nope' } } })).not.toEqual([]);
        expect(compileProblems(compile, { mark: 'nope' }).length).toBeGreaterThan(0);
    });

    it('themes the charts and gives views without an encoding one', () => {
        expect(createChartConfig(LIGHT_CHART_COLORS, 'Instrument Sans').font).toBe('Instrument Sans');
        expect(withViewEncodings({ layer: [{ mark: 'line' }] })).toEqual({ layer: [{ mark: 'line', encoding: {} }] });
    });

    it('writes numbers in full and shares as percentages', () => {
        const config = createChartConfig(LIGHT_CHART_COLORS, 'Instrument Sans');
        const number = CHART_FORMAT_FUNCTIONS[config.numberFormatType!];
        const share = CHART_FORMAT_FUNCTIONS[config.normalizedNumberFormatType!];
        expect(config.customFormatTypes).toBe(true);
        expect([0, 0.0345, 950.5, 2024.6, 12_500, 1_240_000].map(value => number(value))).toEqual(['0', '0.0345', '950.5', '2,025', '12,500', '1,240,000']);
        expect(share(0.25)).toBe('25%');
        // A series without a value at the x of a crosshair is left out of the tooltip
        expect(number(undefined)).toBeUndefined();
        expect(number(null)).toBeUndefined();
    });

    it('writes the labels of an axis in one style, compact when its domain reaches ten thousand', () => {
        expect([0, 2000, 8000].map(value => formatAxisNumber(value, [0, 8000]))).toEqual(['0', '2,000', '8,000']);
        expect([0, 2500, 8000, 16_000].map(value => formatAxisNumber(value, [0, 16_000]))).toEqual(['0', '2.5K', '8K', '16K']);
        expect(formatAxisNumber(-12_000, [-20_000, 0])).toBe('-12K');
        // A scale that the label can't find
        expect(formatAxisNumber(12_000, [])).toBe('12,000');
    });
});

describe('the look of charts that reads their scales', () => {
    const PRODUCT = { field: 'product', type: 'nominal' };
    const REVENUE = { field: 'revenue', type: 'quantitative' };

    it('caps bars, formats quantitative axes and makes the legend keys of areas opaque', () => {
        expect(withChartLook({ mark: 'bar', encoding: { y: PRODUCT, x: REVENUE } })).toEqual({
            mark: { type: 'bar', height: { expr: "min(bandwidth('y'), 24)" } },
            encoding: { y: PRODUCT, x: { ...REVENUE, axis: { labelExpr: "dashqlAxis(datum.value, domain('x'))" } } },
        });
        const area = withChartLook({
            layer: [{ mark: { type: 'area', interpolate: 'monotone' }, encoding: { x: { field: 'week', type: 'temporal' }, y: { ...REVENUE, axis: { title: 'Revenue' } }, color: { field: 'channel', type: 'nominal' } } }],
        }) as { layer: { mark: unknown; encoding: Record<string, unknown> }[] };
        expect(area.layer[0].mark).toEqual({ type: 'area', interpolate: 'monotone' });
        expect(area.layer[0].encoding.y).toEqual({ ...REVENUE, axis: { title: 'Revenue', labelExpr: "dashqlAxis(datum.value, domain('y'))" } });
        expect(area.layer[0].encoding.x).toEqual({ field: 'week', type: 'temporal', axis: { labelExpr: "dashqlTime(datum.value, domain('x'), false)" } });
        expect(area.layer[0].encoding.color).toEqual({
            field: 'channel',
            type: 'nominal',
            legend: {
                orient: 'top',
                direction: 'horizontal',
                columns: { expr: 'max(1, floor(((containerSize()[0] || 800) - 60) / 120))' },
                labelLimit: 96,
                title: null,
                encoding: { symbols: { fillOpacity: { value: 1 } } },
            },
        });
    });

    it('keeps the title and the place of a legend that the spec sets and of a legend of numbers', () => {
        const titled = withChartLook({ mark: 'line', encoding: { color: { field: 'region', type: 'nominal', legend: { title: 'Region' } } } }) as { encoding: { color: { legend: Record<string, unknown> } } };
        expect(titled.encoding.color.legend).toMatchObject({ orient: 'top', title: 'Region' });
        const specs: unknown[] = [
            { mark: 'line', encoding: { color: { field: 'region', type: 'nominal', legend: { orient: 'right' } } } },
            { mark: 'point', encoding: { color: { field: 'revenue', type: 'quantitative' } } },
        ];
        for (const spec of specs) expect(withChartLook(spec)).toBe(spec);
    });

    it('writes the labels of a time axis in one format by the span of its domain', () => {
        const day = Date.UTC(2026, 10, 8);
        expect(formatTimeAxis(day, [Date.UTC(2026, 9, 5), Date.UTC(2026, 11, 3)], true)).toBe('Nov 8');
        expect(formatTimeAxis(day, [Date.UTC(2025, 0, 1), Date.UTC(2027, 0, 1)], true)).toBe('Nov 2026');
        expect(formatTimeAxis(day, [Date.UTC(2000, 0, 1), Date.UTC(2026, 0, 1)], true)).toBe('2026');
        expect(formatTimeAxis(day + 13.5 * 60 * 60 * 1000, [day, day + 24 * 60 * 60 * 1000], true)).toBe('13:30');
        expect(formatTimeAxis(day, [new Date(Date.UTC(2026, 10, 7)), new Date(Date.UTC(2026, 10, 10))], true)).toBe('Nov 8, 00:00');
    });

    it('keeps what a spec sets itself and specs whose scales have other names', () => {
        const specs: unknown[] = [
            { mark: { type: 'bar', height: 10 }, encoding: { y: PRODUCT, x: { ...REVENUE, axis: { format: '$,.0f' } } } },
            { mark: 'bar', encoding: { x: PRODUCT, xOffset: { field: 'year', type: 'nominal' }, y: { ...REVENUE, axis: null } } },
            { mark: { type: 'bar', width: 12 }, encoding: { x: PRODUCT, y: { ...REVENUE, stack: 'normalize' } } },
            { mark: 'area', encoding: { x: PRODUCT, color: { field: 'channel', type: 'nominal', legend: null } } },
            { hconcat: [{ mark: 'bar', encoding: { y: PRODUCT, x: REVENUE } }] },
            { resolve: { scale: { y: 'independent' } }, layer: [{ mark: 'bar', encoding: { y: PRODUCT, x: REVENUE } }] },
        ];
        for (const spec of specs) expect(withChartLook(spec)).toBe(spec);
    });

    it('compiles what it makes', () => {
        const bars = withChartLook({ mark: 'bar', encoding: { y: PRODUCT, x: REVENUE } });
        expect(compileProblems(compile, bars)).toEqual([]);
        const lines = withChartLook({ mark: 'line', encoding: { x: { field: 'day', type: 'temporal' }, y: REVENUE, color: { field: 'region', type: 'nominal' } } });
        expect(compileProblems(compile, lines)).toEqual([]);
    });
});

describe('the crosshair of charts', () => {
    const DAY = { field: 'day', type: 'temporal' };
    const REVENUE = { field: 'revenue', type: 'quantitative' };
    const REGION = { field: 'region', type: 'nominal' };
    const ROWS = [
        { day: 1, region: 'North', revenue: 10 },
        { day: 1, region: 'South.East', revenue: 20 },
        { day: 2, region: 'North', revenue: 30 },
    ];

    it('lists every series at the x of the pointer', () => {
        const spec = { title: 'Revenue', mark: { type: 'line', point: true }, encoding: { x: DAY, y: REVENUE, color: REGION } };
        const crosshair = withCrosshair(spec, ROWS);
        expect(crosshair).toEqual({
            title: 'Revenue',
            layer: [
                { mark: { type: 'line', point: true }, encoding: { x: DAY, y: REVENUE, color: REGION } },
                {
                    transform: [{ pivot: 'region', value: 'revenue', groupby: ['day'] }],
                    mark: { type: 'rule', strokeWidth: 1 },
                    encoding: {
                        x: DAY,
                        opacity: { condition: { param: '__dashql_crosshair', empty: false, value: 1 }, value: 0 },
                        tooltip: [
                            DAY,
                            { field: 'North', type: 'quantitative', title: 'North' },
                            // The dot of a value is no nested field
                            { field: 'South\\.East', type: 'quantitative', title: 'South.East' },
                        ],
                    },
                    params: [{
                        name: '__dashql_crosshair',
                        select: { type: 'point', fields: ['day'], nearest: true, on: 'pointermove', clear: 'pointerout' },
                    }],
                },
            ],
        });
        expect(compileProblems(compile, crosshair)).toEqual([]);
        // The script keeps its spec
        expect(spec).toEqual({ title: 'Revenue', mark: { type: 'line', point: true }, encoding: { x: DAY, y: REVENUE, color: REGION } });
    });

    it('reads a single series with the titles of its axes', () => {
        const spec = { mark: 'area', encoding: { x: { ...DAY, title: 'Day' }, y: { ...REVENUE, title: 'Revenue' } } };
        const crosshair = withCrosshair(spec, ROWS) as unknown as { layer: { transform: unknown[]; encoding: { tooltip: unknown } }[] };
        expect(crosshair.layer[1].transform).toEqual([]);
        expect(crosshair.layer[1].encoding.tooltip).toEqual([{ ...DAY, title: 'Day' }, { ...REVENUE, title: 'Revenue' }]);
        expect(compileProblems(compile, crosshair)).toEqual([]);
    });

    it('keeps the selections in the view and the variables, data and transforms on top', () => {
        const brush = { name: 'brush', select: { type: 'interval', encodings: ['x'] } };
        const variable = { name: '__dashql_crosshair', value: false };
        const transform = [{ filter: 'datum.revenue > 0' }];
        const spec = { data: { name: 'source' }, transform, params: [brush, variable], mark: 'line', encoding: { x: DAY, y: REVENUE } };
        const crosshair = withCrosshair(spec, ROWS) as unknown as Record<string, unknown> & { layer: Record<string, unknown>[] };
        expect(crosshair.data).toEqual({ name: 'source' });
        expect(crosshair.transform).toBe(transform);
        expect(crosshair.params).toEqual([variable]);
        expect(crosshair.layer[0].params).toEqual([brush]);
        // The name of the crosshair is free
        expect((crosshair.layer[1].params as { name: string }[])[0].name).toBe('__dashql_crosshair_2');
        expect(compileProblems(compile, crosshair)).toEqual([]);
    });

    it('leaves other charts alone', () => {
        const many = Array.from({ length: CROSSHAIR_MAX_SERIES + 1 }, (_, i) => ({ day: 1, region: `r${i}`, revenue: i }));
        const specs: unknown[] = [
            { mark: 'bar', encoding: { x: DAY, y: REVENUE } },
            { mark: 'line', encoding: { x: { field: 'region', type: 'nominal' }, y: REVENUE } },
            { mark: 'line', encoding: { x: { ...DAY, timeUnit: 'month' }, y: REVENUE } },
            { mark: 'line', encoding: { x: DAY, y: { ...REVENUE, aggregate: 'sum' } } },
            { mark: 'line', encoding: { x: DAY, y: REVENUE, strokeDash: REGION } },
            { mark: 'line', encoding: { x: DAY, y: REVENUE, color: { ...REGION, type: 'quantitative' } } },
            { layer: [{ mark: 'line', encoding: { x: DAY, y: REVENUE } }] },
        ];
        for (const spec of specs) expect(withCrosshair(spec, ROWS)).toBe(spec);
        const crowded = { mark: 'line', encoding: { x: DAY, y: REVENUE, color: REGION } };
        expect(withCrosshair(crowded, many)).toBe(crowded);
    });
});

