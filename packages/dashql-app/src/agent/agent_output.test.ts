import * as arrow from 'apache-arrow';
import { describe, expect, it } from 'vitest';

import { vectorFromArray } from '@akohn/dashql/platform/testing/arrow_fixtures';
import { describeTable } from './agent_output.js';

/// The cells of a column in the rows that the agent reads
function cellsOf(type: arrow.DataType, values: unknown[]): string[] {
    const table = new arrow.Table({ c: vectorFromArray(values, type) });
    // After the schema, the header and the rule
    return describeTable(table, values.length).split('\n').slice(3, -1).map(line => line.trim());
}

describe('the rows of a result for the agent', () => {
    it('prints the schema, the rows and what it leaves out', () => {
        const table = new arrow.Table({
            name: vectorFromArray(['a', null, 'c'], new arrow.Utf8()),
            count: vectorFromArray([1234567n, 2n, 3n], new arrow.Int64()),
        });
        expect(describeTable(table, 2, 5)).toBe(`  name Utf8, count Int64
  name | count
  -----+--------
  a    | 1234567
  NULL | 2
  ⚠ showing the first 2 of 5 rows, 3 more
`);
    });

    it('prints numbers, booleans and texts as they are', () => {
        expect(cellsOf(new arrow.Int32(), [1234567, null])).toEqual(['1234567', 'NULL']);
        expect(cellsOf(new arrow.Float64(), [1234.56789, 0.00012345])).toEqual(['1234.56789', '0.00012345']);
        expect(cellsOf(new arrow.Bool(), [true, false])).toEqual(['true', 'false']);
        expect(cellsOf(new arrow.Utf8(), ['two\nlines', 'x'.repeat(50)])).toEqual(['two lines', `${'x'.repeat(39)}…`]);
        expect(cellsOf(new arrow.Dictionary(new arrow.Utf8(), new arrow.Int32()), ['a', 'a'])).toEqual(['a', 'a']);
    });

    it('prints decimals, dates, times, intervals and nested values by their type', () => {
        const decimal = new arrow.Decimal(2, 10, 128);
        const amounts = [105, 123456].map(value => Uint32Array.from([value, 0, 0, 0]));
        const midnight = Date.UTC(2024, 0, 1);
        expect(cellsOf(decimal, [...amounts, null])).toEqual(['1.05', '1234.56', 'NULL']);
        expect(cellsOf(new arrow.DateDay(), [new Date(midnight)])).toEqual(['Mon, Jan 1, 2024']);
        expect(cellsOf(new arrow.TimestampMicrosecond(), [midnight])).toEqual(['1/1/24, 12:00:00 AM']);
        expect(cellsOf(new arrow.TimeMicrosecond(), [3_661_000_000n])).toEqual(['01:01:01']);
        expect(cellsOf(new arrow.IntervalMonthDayNano(), [Int32Array.from([13, 2, 0, 0])])).toEqual(['1y 1mo 2d']);
        expect(cellsOf(new arrow.List(new arrow.Field('item', decimal)), [amounts])).toEqual(['[1.05, 1234.56]']);
        expect(cellsOf(new arrow.Struct([new arrow.Field('n', new arrow.Int32())]), [{ n: 1234 }])).toEqual(['{n: 1234}']);
    });
});
