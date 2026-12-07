import * as arrow from 'apache-arrow';
import { vi } from 'vitest';
import { arrowValueToJson, ArrowTableFormatter, ArrowTextColumnFormatter, dataTypeToString, isArrowListType, isArrowStructuredType, makeArrowValueFormatter } from './arrow_formatter.js';
import { TestLogger } from '../testing/test_logger.js';
import { mockTimeZone } from '../testing/time_zone.js';
import type { LoggerLike } from '../logger/logger.js';
import { Int128 } from '../utils/int128.js';
import { tableFromArrays, vectorFromArray } from '../testing/arrow_fixtures.js';

describe('TableFormatter', () => {
    it("can be constructed from a single column", () => {
        const logger = new TestLogger();
        const LENGTH = 10;
        const testData = Int32Array.from(
            { length: LENGTH },
            () => Number((Math.random() * 20).toFixed(0)));
        const table = tableFromArrays({
            test: testData,
        });

        const formatter = new ArrowTableFormatter(table.schema, table.batches, logger);
        expect(formatter.getValue(0, 0)).toEqual(testData[0].toString());
    });

    it("reads only requested rows and reads them once", () => {
        const table = tableFromArrays({ test: Int32Array.from([10, 20, 30]) });
        const column = table.batches[0].getChildAt(0)!;
        vi.spyOn(table.batches[0], 'getChildAt').mockReturnValue(column);
        const get = vi.spyOn(column, 'get');
        const formatter = new ArrowTableFormatter(table.schema, table.batches, new TestLogger());

        expect(formatter.getValue(1, 0)).toEqual('20');
        expect(formatter.getValue(1, 0)).toEqual('20');
        expect(get.mock.calls).toEqual([[1]]);
    });

    it("finds the rows of every batch", () => {
        const batchOf = (...values: number[]) => tableFromArrays({ test: Int32Array.from(values) }).batches[0];
        const batches = [batchOf(), batchOf(1, 2), batchOf(), batchOf(3), batchOf(4, 5), batchOf()];
        const formatter = new ArrowTableFormatter(batches[0].schema, batches, new TestLogger());
        expect(Array.from({ length: 5 }, (_, row) => formatter.getValue(row, 0))).toEqual(['1', '2', '3', '4', '5']);
    });
});

function field(name: string, type: arrow.DataType): arrow.Field {
    return new arrow.Field(name, type);
}

/// The texts of values as the grid shows them: written into a vector, read from it and formatted by its type
function formatVector(type: arrow.DataType, values: unknown[]): (string | null)[] {
    const formatter = makeArrowValueFormatter(field('c', type));
    return Array.from(vectorFromArray(values, type), value => formatter.format(value));
}

describe('makeArrowValueFormatter', () => {
    it('formats integers with thousands separators', () => {
        const f = makeArrowValueFormatter(field('n', new arrow.Int32()));
        expect(f.format(1234567)).toBe('1,234,567');
    });

    it('formats booleans as true/false', () => {
        const f = makeArrowValueFormatter(field('b', new arrow.Bool()));
        expect(f.format(true)).toBe('true');
        expect(f.format(false)).toBe('false');
    });

    it('passes through utf8 text and maps empty to null', () => {
        const f = makeArrowValueFormatter(field('s', new arrow.Utf8()));
        expect(f.format('hello')).toBe('hello');
        expect(f.format('')).toBeNull();
    });

    it('maps null/undefined to null', () => {
        const f = makeArrowValueFormatter(field('n', new arrow.Float64()));
        expect(f.format(null)).toBeNull();
        expect(f.format(undefined)).toBeNull();
    });

    it('formats the items of a list by their type', () => {
        const listOf = (type: arrow.DataType) => new arrow.List(field('item', type));
        expect(formatVector(listOf(new arrow.Int32()), [[1000, 2, null, 4, 5, 6], [], null])).toEqual(['[1000, 2, null, 4, 5, ... +1 more]', '[]', null]);
        expect(formatVector(listOf(new arrow.Float64()), [[1, 0.123456]])).toEqual(['[1, 0.1235]']);
        expect(formatVector(listOf(new arrow.Utf8()), [['a', '', null]])).toEqual(['["a", "", null]']);
        expect(formatVector(listOf(new arrow.Decimal(2, 10, 128)), [[Int128.encodeLE(105n), Int128.encodeLE(-200n)]])).toEqual(['[1.05, -2]']);
        expect(formatVector(listOf(new arrow.DateDay()), [[new Date(Date.UTC(2024, 0, 1))]])).toEqual(['[Mon, Jan 1, 2024]']);
        expect(formatVector(listOf(listOf(new arrow.Bool())), [[[true], [false, null]]])).toEqual(['[[true], [false, null]]']);
        expect(formatVector(new arrow.FixedSizeList(2, field('item', new arrow.Int32())), [[1, 2]])).toEqual(['[1, 2]']);
    });

    it('formats the fields of a struct by their type', () => {
        const type = new arrow.Struct([
            field('n', new arrow.Int32()),
            field('s', new arrow.Utf8()),
            field('amount', new arrow.Decimal(2, 10, 128)),
            field('days', new arrow.List(field('item', new arrow.DateDay()))),
        ]);
        expect(formatVector(type, [
            { n: 1000, s: 'x', amount: Int128.encodeLE(105n), days: [new Date(Date.UTC(2024, 0, 1))] },
            { n: null, s: null, amount: null, days: null },
            null,
        ])).toEqual(['{n: 1000, s: "x", amount: 1.05, days: [Mon, Jan 1, 2024]}', '{n: null, s: null, amount: null, days: null}', null]);
        const wide = new arrow.Struct(['a', 'b', 'c', 'd', 'e', 'f'].map(name => field(name, new arrow.Int32())));
        expect(formatVector(wide, [{ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 }])).toEqual(['{a: 1, b: 2, c: 3, d: 4, e: 5, ... +1 more}']);
    });

    it('formats the keys and the values of a map by their type', () => {
        const mapOf = (key: arrow.DataType, value: arrow.DataType) =>
            new arrow.Map_(field('entries', new arrow.Struct([field('key', key), field('value', value)])) as never);
        expect(formatVector(mapOf(new arrow.Utf8(), new arrow.Decimal(2, 10, 128)), [new Map([['k', Int128.encodeLE(105n)], ['l', null]])])).toEqual(['{k: 1.05, l: null}']);
        expect(formatVector(mapOf(new arrow.DateDay(), new arrow.Utf8()), [new Map([[new Date(Date.UTC(2024, 0, 1)), 'x']])])).toEqual(['{Mon, Jan 1, 2024: "x"}']);
    });

    it('formats the values of a dictionary by their type', () => {
        expect(formatVector(new arrow.Dictionary(new arrow.Utf8(), new arrow.Int32()), ['x', null, 'x'])).toEqual(['x', null, 'x']);
        expect(formatVector(new arrow.Dictionary(new arrow.DateDay(), new arrow.Int32()), [new Date(Date.UTC(2024, 0, 1))])).toEqual(['Mon, Jan 1, 2024']);
    });

    it('formats intervals of every unit', () => {
        const parts = (...values: number[]) => Int32Array.from(values);
        expect(formatVector(new arrow.IntervalYearMonth(), [parts(1, 2), parts(-1, -2), parts(0, 0), null])).toEqual(['1y 2mo', '-1y -2mo', '0', null]);
        expect(formatVector(new arrow.IntervalDayTime(), [parts(2, 5), parts(-1, 0), parts(0, 0)])).toEqual(['2d 5ms', '-1d', '0']);
        // The nanoseconds are the two halves of an integer of 64 bits, the low one first
        expect(formatVector(new arrow.IntervalMonthDayNano(), [
            parts(13, 2, 3_000_000, 0),
            parts(0, 0, 5, 0),
            parts(0, 0, 2 ** 31, 1),
            parts(0, 0, -3_000_000, -1),
            parts(0, 0, 0, 0),
        ])).toEqual(['1y 1mo 2d 3ms', '5ns', '6442ms', '-3ms', '0']);
    });

    it('formats decimals with the scale of their type', () => {
        const values = [105n, 1n, -12345n, -50n, 4200n].map(value => Int128.encodeLE(value));
        expect(formatVector(new arrow.Decimal(2, 10, 128), [...values, null])).toEqual(['1.05', '0.01', '-123.45', '-0.5', '42', null]);
        expect(formatVector(new arrow.Decimal(24, 38, 128), [Int128.encodeLE(10n ** 24n)])).toEqual(['1']);
    });

    describe('in New York', () => {
        beforeEach(() => mockTimeZone('America/New_York'));
        afterEach(() => vi.restoreAllMocks());

        const midnight = Date.UTC(2024, 0, 1);

        it.each<[string, arrow.DataType]>([
            ['days', new arrow.DateDay()],
            ['milliseconds', new arrow.DateMillisecond()],
        ])('formats a date in %s as its day', (_name, type) => {
            expect(formatVector(type, [new Date(midnight), null])).toEqual(['Mon, Jan 1, 2024', null]);
        });

        // Arrow's GetVisitor normalizes every timestamp unit to epoch-milliseconds before the value
        // reaches the formatter, so all four units must render to the same instant. Regression test
        // for microsecond `now()`/`current_timestamp` rendering as 1970 due to a double conversion.
        it.each<[string, (timezone?: string) => arrow.Timestamp]>([
            ['seconds', zone => new arrow.TimestampSecond(zone)],
            ['milliseconds', zone => new arrow.TimestampMillisecond(zone)],
            ['microseconds', zone => new arrow.TimestampMicrosecond(zone)],
            ['nanoseconds', zone => new arrow.TimestampNanosecond(zone)],
        ])('formats a timestamp in %s as its wall clock, one with a zone as the local time', (_name, typeOf) => {
            expect(formatVector(typeOf(), [midnight, null])).toEqual(['1/1/24, 12:00:00 AM', null]);
            expect(formatVector(typeOf('UTC'), [midnight, null])).toEqual(['12/31/23, 7:00:00 PM', null]);
        });
    });
});

describe('makeArrowValueFormatter of other types', () => {
    it.each<[string, arrow.DataType, unknown, string | null]>([
        ['days of a duration', new arrow.DurationSecond(), 90061n, '1d 1h 1m 1s'],
        ['milliseconds of a duration', new arrow.DurationMillisecond(), 1500n, '1.500s'],
        ['an empty duration', new arrow.DurationMicrosecond(), 0n, '0s'],
        ['a negative duration', new arrow.DurationNanosecond(), -2_000_000_000n, '-2s'],
        ['a time in seconds', new arrow.TimeSecond(), 3661, '01:01:01'],
        ['a time in milliseconds', new arrow.TimeMillisecond(), 3_723_456, '01:02:03.456'],
        ['a time in microseconds', new arrow.TimeMicrosecond(), 1_000_000n, '00:00:01'],
        ['a time in nanoseconds', new arrow.TimeNanosecond(), 1_500_000_000n, '00:00:01.500'],
        ['bytes as hex', new arrow.Binary(), Uint8Array.from([1, 255]), '0x01ff'],
        ['long bytes truncated', new arrow.Binary(), new Uint8Array(40), `0x${'00'.repeat(32)}... (+8 bytes)`],
        ['a union string', new arrow.DenseUnion([0], [field('s', new arrow.Utf8())]), 'x', 'x'],
        ['a union number', new arrow.DenseUnion([0], [field('n', new arrow.Int32())]), 3, '3'],
        ['a union object', new arrow.DenseUnion([0], [field('n', new arrow.Int32())]), { n: 3 }, '{"n":3}'],
        ['a null column', new arrow.Null(), 1, null],
    ])('formats %s', (_name, type, value, expected) => {
        expect(makeArrowValueFormatter(field('c', type)).format(value)).toEqual(expected);
    });

    it('warns about unsupported types and renders them empty', () => {
        const logger = { warn: vi.fn() } as unknown as LoggerLike;
        const f = makeArrowValueFormatter(field('v', new arrow.Utf8View()), logger);
        expect(f.format('text')).toEqual('');
        expect(logger.warn).toHaveBeenCalledTimes(1);
    });
});

describe('dataTypeToString', () => {
    it.each<[arrow.DataType, string]>([
        [new arrow.Decimal(2, 10, 128), 'Decimal(10,2)'],
        [new arrow.TimestampSecond(), 'Timestamp(s)'],
        [new arrow.TimestampMillisecond(), 'Timestamp(ms)'],
        [new arrow.TimestampMicrosecond(), 'Timestamp(us)'],
        [new arrow.TimestampNanosecond(), 'Timestamp(ns)'],
        [new arrow.Utf8(), 'Text'],
        [new arrow.Int32(), 'Int32'],
    ])('names %s', (type, name) => {
        expect(dataTypeToString(type)).toEqual(name);
    });
});

describe('arrowValueToJson', () => {
    it('converts nested Arrow list vectors without truncating values', () => {
        const innerType = new arrow.List(new arrow.Field('item', new arrow.Int64(), true));
        const outerType = new arrow.List(new arrow.Field('item', innerType, true));
        const values = vectorFromArray([[[1n, 2n], null, [3n, 4n, 5n, 6n, 7n, 8n]]], outerType);

        expect(arrowValueToJson(values.get(0), outerType)).toEqual([
            [1n, 2n],
            null,
            [3n, 4n, 5n, 6n, 7n, 8n],
        ]);
    });

    it('converts Arrow struct rows nested in lists to plain objects', () => {
        const structType = new arrow.Struct([
            new arrow.Field('name', new arrow.Utf8(), false),
            new arrow.Field('active', new arrow.Bool(), false),
        ]);
        const listType = new arrow.List(new arrow.Field('item', structType, true));
        const values = vectorFromArray([[{ name: 'one', active: true }]], listType);

        expect(arrowValueToJson(values.get(0), listType)).toEqual([{ name: 'one', active: true }]);
    });

    it('shows the values in lists, structs and maps like the grid, plain values as they are', () => {
        const midnight = Date.UTC(2024, 0, 1);
        const decimal = new arrow.Decimal(2, 10, 128);
        const listOf = (type: arrow.DataType) => new arrow.List(field('item', type));
        const mapType = new arrow.Map_(field('entries', new arrow.Struct([field('key', new arrow.DateDay()), field('value', decimal)])) as never);
        const type = new arrow.Struct([
            field('amounts', listOf(decimal)),
            field('day', new arrow.DateDay()),
            field('at', new arrow.TimestampMicrosecond()),
            field('time', new arrow.TimeMicrosecond()),
            field('span', new arrow.IntervalMonthDayNano()),
            field('bytes', new arrow.Binary()),
            field('rows', listOf(new arrow.Struct([field('amount', decimal), field('n', new arrow.Int32())]))),
            field('rates', mapType),
            field('label', new arrow.Dictionary(new arrow.Utf8(), new arrow.Int32())),
            field('half', new arrow.Float64()),
            field('big', new arrow.Int64()),
            field('active', new arrow.Bool()),
            field('text', new arrow.Utf8()),
            field('nothing', decimal),
        ]);
        const values = vectorFromArray([{
            amounts: [Int128.encodeLE(105n), null, Int128.encodeLE(-50n)],
            day: new Date(midnight),
            at: midnight,
            time: 3_600_000_000n,
            span: Int32Array.from([14, 2, 0, 0]),
            bytes: Uint8Array.from([1, 255]),
            rows: [{ amount: Int128.encodeLE(1n), n: 1000 }],
            rates: new Map([[new Date(midnight), Int128.encodeLE(250n)]]),
            label: 'x',
            half: 0.5,
            big: 7n,
            active: true,
            text: '',
            nothing: null,
        }], type);

        expect(arrowValueToJson(values.get(0), type)).toEqual({
            amounts: ['1.05', null, '-0.5'],
            day: 'Mon, Jan 1, 2024',
            at: '1/1/24, 12:00:00 AM',
            time: '01:00:00',
            span: '1y 2mo 2d',
            bytes: '0x01ff',
            rows: [{ amount: '0.01', n: 1000 }],
            rates: { 'Mon, Jan 1, 2024': '2.5' },
            label: 'x',
            half: 0.5,
            big: 7n,
            active: true,
            text: '',
            nothing: null,
        });
    });
});

describe('isArrowListType', () => {
    it('recognizes variable and fixed-size lists', () => {
        const item = new arrow.Field('item', new arrow.Int32(), true);

        expect(isArrowListType(new arrow.List(item))).toBe(true);
        expect(isArrowListType(new arrow.FixedSizeList(2, item))).toBe(true);
        expect(isArrowListType(new arrow.Utf8())).toBe(false);
    });
});

describe('isArrowStructuredType', () => {
    it('recognizes list and struct values', () => {
        const item = new arrow.Field('item', new arrow.Int32(), true);

        expect(isArrowStructuredType(new arrow.List(item))).toBe(true);
        expect(isArrowStructuredType(new arrow.Struct([item]))).toBe(true);
        expect(isArrowStructuredType(new arrow.Utf8())).toBe(false);
    });
});

describe('ArrowTextColumnFormatter of values beyond the safe integers', () => {
    /// A batch of one Timestamp(ms) column, Arrow JS refuses to read values beyond 2^53 as numbers
    function timestampBatch(values: (bigint | null)[]) {
        const type = new arrow.TimestampMillisecond();
        const data = new BigInt64Array(values.map(value => value ?? 0n));
        const nullBitmap = new Uint8Array(Math.ceil(values.length / 8));
        values.forEach((value, i) => { if (value != null) nullBitmap[i >> 3] |= 1 << (i & 7); });
        const nullCount = values.filter(value => value == null).length;
        const column = arrow.makeData({ type, length: values.length, nullCount, nullBitmap, data });
        const schema = new arrow.Schema([new arrow.Field('ts', type, true)]);
        const batch = new arrow.RecordBatch(schema, arrow.makeData({
            type: new arrow.Struct(schema.fields), length: values.length, nullCount: 0, children: [column],
        }));
        return { schema, batch };
    }

    it('reads single raw values when Arrow cannot convert them', () => {
        const huge = 2n ** 60n;
        const { schema, batch } = timestampBatch([null, huge, 1000n]);
        const formatter = new ArrowTextColumnFormatter(new TestLogger(), 0, schema, [batch]);
        expect(formatter.getValue(0, 1)).toBe(huge.toString());
        expect(formatter.getValue(0, 0)).toBeNull();
        expect(formatter.getValue(0, 2)).toEqual('1/1/70, 12:00:01 AM');
    });

    it('renders dates beyond the range of dates as their epoch milliseconds', () => {
        const format = makeArrowValueFormatter(field('d', new arrow.DateMillisecond())).format;
        expect(format(9e15)).toBe('9000000000000000');
    });
});
