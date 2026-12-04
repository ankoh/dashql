import * as vegaLite from 'vega-lite';

import {
    CHART_FORMAT_FUNCTIONS,
    chartSpecProblems,
    compileProblems,
    createChartConfig,
    CROSSHAIR_MAX_SERIES,
    LIGHT_CHART_COLORS,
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

    it('writes numbers like KPI cards and shares as percentages', () => {
        const config = createChartConfig(LIGHT_CHART_COLORS, 'Instrument Sans');
        const number = CHART_FORMAT_FUNCTIONS[config.numberFormatType!];
        const share = CHART_FORMAT_FUNCTIONS[config.normalizedNumberFormatType!];
        expect(config.customFormatTypes).toBe(true);
        expect([0, 950.5, 2024, 12_500, 1_240_000].map(number)).toEqual(['0', '950.5', '2,024', '12.5K', '1.24M']);
        expect(share(0.25)).toBe('25%');
        // A series without a value at the x of a crosshair is left out of the tooltip
        expect(number(undefined)).toBeUndefined();
        expect(number(null)).toBeUndefined();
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

