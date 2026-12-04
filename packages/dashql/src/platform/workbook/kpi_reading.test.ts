import * as buffers from '../../core/buffers.js';
import { tableFromArrays } from '../testing/arrow_fixtures.js';
import { formatKpiChange, formatKpiNumber, kpiBase, kpiProblems, readKpi } from './kpi_reading.js';

const Delta = buffers.visualization.KpiDelta;

function spec(value: string | null = null, x: string | null = null, delta = Delta.PREVIOUS) {
    return new buffers.visualization.KpiSpecT(value, x, delta);
}

describe('the reading of a KPI card', () => {
    it('reads the last row against the previous one, the first column is the x axis', () => {
        const table = tableFromArrays({ day: new Int32Array([1, 2, 4]), revenue: new Float64Array([100, 200, 150]) });
        const reading = readKpi(table, spec());
        expect(reading.label).toBe('revenue');
        expect(reading.value).toBe('150');
        expect(reading.change).toBeCloseTo(-0.25);
        // The x axis places the points, the gap between 2 and 4 is wider
        expect(reading.points).toEqual([[0, 0], [1 / 3, 1], [1, 0.5]]);
        expect(reading).toMatchObject({ rows: 3, numeric: true, xLabel: 'day', ordered: true });
        expect(readKpi(table, spec(null, null, Delta.FIRST)).change).toBeCloseTo(0.5);
        expect(readKpi(table, spec(null, null, Delta.NONE)).change).toBeNull();
    });

    it('takes the named columns', () => {
        const table = tableFromArrays({ revenue: new Int32Array([5, 10]), day: new Int32Array([1, 2]), note: ['a', 'b'] });
        const reading = readKpi(table, spec('revenue', 'day'));
        expect(reading.label).toBe('revenue');
        expect(reading.value).toBe('10');
        expect(reading.change).toBeCloseTo(1);
        expect(reading.points).toEqual([[0, 0], [1, 1]]);
        expect(readKpi(table, spec('total')).missing).toBe('Result has no column total');
        expect(readKpi(table, spec('revenue', 'date')).missing).toBe('Result has no column date');
    });

    it('shows only the value of a single row', () => {
        const reading = readKpi(tableFromArrays({ total: new Float64Array([1234567]) }), spec());
        expect(reading.value).toBe('1.23M');
        expect(reading.change).toBeNull();
        expect(reading.points).toEqual([]);
        expect(reading.xLabel).toBeNull();
    });

    it('spaces the points evenly over an x axis of text or out of order, and shows a text value as written', () => {
        const table = tableFromArrays({ region: ['north', 'south', 'west'], revenue: new Int32Array([1, 3, 2]) });
        expect(readKpi(table, spec()).points).toEqual([[0, 0], [0.5, 1], [1, 0.5]]);
        expect(readKpi(table, spec()).ordered).toBeNull();
        const unordered = readKpi(tableFromArrays({ day: new Int32Array([3, 1, 2]), n: new Int32Array([1, 3, 2]) }), spec());
        expect(unordered.ordered).toBe(false);
        expect(unordered.points).toEqual([[0, 0], [0.5, 1], [1, 0.5]]);
        const status = readKpi(tableFromArrays({ status: ['red', 'green'] }), spec());
        expect(status.value).toBe('green');
        expect(status.numeric).toBe(false);
        expect(status.change).toBeNull();
        expect(status.points).toEqual([]);
    });

    it('has no change against zero and no value without rows', () => {
        expect(readKpi(tableFromArrays({ n: new Int32Array([0, 5]) }), spec()).change).toBeNull();
        const empty = readKpi(tableFromArrays({ n: new Int32Array([]) }), spec());
        expect(empty.value).toBeNull();
        expect(empty.points).toEqual([]);
    });

    it('labels the axes of the chart, dates as short as their span allows', () => {
        const day = (date: string) => Date.parse(`${date}T00:00:00Z`);
        const daily = tableFromArrays({
            day: [new Date(day('2026-09-01')), new Date(day('2026-09-02')), new Date(day('2026-10-30'))],
            revenue: new Float64Array([38_700, 50_840, 49_300]),
        });
        expect(readKpi(daily, spec()).axis).toEqual({ xFirst: 'Sep 1', xLast: 'Oct 30', xBase: 'Sep 2', yMin: '38.7K', yMax: '50.84K' });
        const monthly = tableFromArrays({
            month: [new Date(day('2026-01-01')), new Date(day('2026-11-01'))],
            conversion: new Float64Array([0.0239, 0.0322]),
        });
        expect(readKpi(monthly, spec(null, null, Delta.FIRST)).axis).toEqual({ xFirst: 'Jan', xLast: 'Nov', xBase: 'Jan', yMin: '0.0239', yMax: '0.0322' });
        // Numbers label a numeric x axis, a single row has no chart and no axis
        expect(readKpi(tableFromArrays({ n: new Int32Array([1, 2]), v: new Int32Array([5, 7]) }), spec(null, null, Delta.NONE)).axis)
            .toEqual({ xFirst: '1', xLast: '2', xBase: null, yMin: '5', yMax: '7' });
        expect(readKpi(tableFromArrays({ total: new Int32Array([5]) }), spec()).axis).toBeNull();
    });

    it('reads a result of half a million rows, more numbers than a call takes as arguments', () => {
        const rows = 500_000;
        const start = Date.parse('2026-01-01T00:00:00Z');
        const table = tableFromArrays({
            at: Array.from({ length: rows }, (_, i) => new Date(start + i * 60_000)),
            value: Float64Array.from({ length: rows }, (_, i) => 1 + (i % 1000)),
        });
        const line = readKpi(table, spec());
        expect(line.value).toBe('1,000');
        expect(line.points).toHaveLength(rows);
        expect(line.axis).toEqual({ xFirst: 'Jan 1', xLast: 'Dec 14', xBase: 'Dec 14', yMin: '1', yMax: '1,000' });
        // Bars rise from zero
        const bars = readKpi(table, new buffers.visualization.KpiSpecT(null, null, Delta.PREVIOUS, buffers.visualization.KpiChart.BAR));
        expect(bars.axis).toMatchObject({ yMin: null, yMax: '1,000' });
        expect(bars.zero).toBe(0);
    });

    it('compares with a base column in the last row, tones the change by the better direction', () => {
        const KpiSpec = buffers.visualization.KpiSpecT;
        const Better = buffers.visualization.KpiBetter;
        const Chart = buffers.visualization.KpiChart;
        const table = tableFromArrays({ day: new Int32Array([1, 2]), revenue: new Float64Array([90, 120]), 'last week': new Float64Array([80, 100]) });
        // A delta would compare with the row before, the base column of the last row wins
        const reading = readKpi(table, new KpiSpec('revenue', 'day', Delta.FIRST, Chart.LINE, 'last week'));
        expect(reading.change).toBeCloseTo(0.2);
        expect(reading).toMatchObject({ tone: 'good', versus: 'last week', baseValue: '100' });
        expect(kpiBase(new KpiSpec('revenue', 'day', Delta.FIRST, Chart.LINE, 'last week'))).toBe('last week');
        // A rise is bad when a fall is better, no change is neutral
        expect(readKpi(table, new KpiSpec('revenue', 'day', Delta.PREVIOUS, Chart.LINE, 'last week', Better.DOWN)).tone).toBe('bad');
        expect(readKpi(table, new KpiSpec('revenue', 'day', Delta.PREVIOUS, Chart.LINE, null, Better.DOWN)).tone).toBe('bad');
        expect(readKpi(tableFromArrays({ n: new Int32Array([5, 4]) }), new KpiSpec(null, null, Delta.PREVIOUS, Chart.LINE, null, Better.DOWN)).tone).toBe('good');
        expect(readKpi(tableFromArrays({ n: new Int32Array([5, 5]) }), spec()).tone).toBe('neutral');
        // Without a base column the change compares with the x of its row
        expect(readKpi(table, spec()).versus).toBe('1');
        // A single row compares with its base column
        const single = readKpi(tableFromArrays({ revenue: new Int32Array([30]), prior: new Int32Array([40]) }), new KpiSpec('revenue', null, Delta.PREVIOUS, Chart.LINE, 'prior'));
        expect(single.change).toBeCloseTo(-0.25);
        expect(single.tone).toBe('bad');
        expect(readKpi(table, new KpiSpec('revenue', 'day', Delta.PREVIOUS, Chart.LINE, 'prior')).missing).toBe('Result has no column prior');
    });

    it('formats the value, the base and the labels of the values in the format of the card', () => {
        const KpiSpec = buffers.visualization.KpiSpecT;
        const Better = buffers.visualization.KpiBetter;
        const Chart = buffers.visualization.KpiChart;
        const table = tableFromArrays({ day: new Int32Array([1, 2]), rate: new Float64Array([0.0412, 0.0523]), prior: new Float64Array([0.05, 0.05]) });
        const reading = readKpi(table, new KpiSpec('rate', 'day', Delta.PREVIOUS, Chart.LINE, 'prior', Better.UP, '.1%'));
        expect(reading).toMatchObject({ value: '5.2%', baseValue: '5.0%' });
        expect(reading.axis).toMatchObject({ yMin: '4.1%', yMax: '5.2%' });
        const money = tableFromArrays({ revenue: new Float64Array([1_234_567]) });
        expect(readKpi(money, new KpiSpec(null, null, Delta.PREVIOUS, Chart.LINE, null, Better.UP, '$,.3~s')).value).toBe('$1.23M');
        // Thousands and billions are written like the compact numbers of cards
        const thousands = tableFromArrays({ revenue: new Float64Array([34_400]) });
        expect(readKpi(thousands, new KpiSpec(null, null, Delta.PREVIOUS, Chart.LINE, null, Better.UP, '$,.3~s')).value).toBe('$34.4K');
        const billions = tableFromArrays({ revenue: new Float64Array([-2_500_000_000]) });
        expect(readKpi(billions, new KpiSpec(null, null, Delta.PREVIOUS, Chart.LINE, null, Better.UP, '.2s')).value).toBe('−2.5B');
        // A specifier that d3-format rejects leaves the numbers compact
        expect(readKpi(money, new KpiSpec(null, null, Delta.PREVIOUS, Chart.LINE, null, Better.UP, '%%')).value).toBe('1.23M');
    });

    it('formats numbers compactly from ten thousand on and changes with their sign', () => {
        expect(formatKpiNumber(9999.5)).toBe('9,999.5');
        expect(formatKpiNumber(0.032_18)).toBe('0.0322');
        expect(formatKpiNumber(12_345)).toBe('12.35K');
        expect(formatKpiChange(0.031)).toBe('+3.1%');
        expect(formatKpiChange(-0.5)).toBe('-50%');
    });

    it('names what is likely not meant', () => {
        const problems = (table: ReturnType<typeof tableFromArrays>, kpi = spec()) =>
            kpiProblems(readKpi(table, kpi), table.schema.fields.map((field: { name: string }) => field.name));
        expect(problems(tableFromArrays({ day: new Int32Array([1, 2]), n: new Int32Array([1, 2]) }))).toEqual([]);
        expect(problems(tableFromArrays({ n: new Int32Array([7]) }))).toEqual([]);
        expect(problems(tableFromArrays({ day: new Int32Array([1]) }), spec('total'))).toEqual([
            'the column "total" of the tag is no column of the result, its columns are day',
        ]);
        expect(problems(tableFromArrays({}))).toEqual(['the result has no columns, the card shows no value']);
        expect(problems(tableFromArrays({ n: new Int32Array([]) }))).toEqual(['the result has no rows, the card shows a dash']);
        expect(problems(tableFromArrays({ day: new Int32Array([2, 1]), n: new Int32Array([1, 2]) }))).toEqual([
            'the rows are not in the order of day, the card shows the last row and compares it with the row before it: add order by day',
        ]);
        expect(problems(tableFromArrays({ n: new Int32Array([1, 2]), region: ['a', 'b'] }))[0]).toMatch(/^region is no column of numbers/);
    });
});
