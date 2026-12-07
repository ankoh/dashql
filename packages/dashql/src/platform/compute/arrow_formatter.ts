import * as arrow from 'apache-arrow';
import { Int128, Decimal128 } from '../utils/int128.js';
import { LoggerLike } from '../logger/logger.js';

const LOG_CTX = 'arrow_formatter';

/// Format a duration value to a human-readable string
function formatDuration(value: bigint, unit: arrow.TimeUnit): string {
    // Convert to milliseconds first
    let ms: bigint;
    switch (unit) {
        case arrow.TimeUnit.SECOND:
            ms = value * 1000n;
            break;
        case arrow.TimeUnit.MILLISECOND:
            ms = value;
            break;
        case arrow.TimeUnit.MICROSECOND:
            ms = value / 1000n;
            break;
        case arrow.TimeUnit.NANOSECOND:
            ms = value / 1000000n;
            break;
        default:
            ms = value;
    }

    const isNegative = ms < 0n;
    if (isNegative) ms = -ms;

    const totalSeconds = ms / 1000n;
    const milliseconds = ms % 1000n;
    const seconds = totalSeconds % 60n;
    const totalMinutes = totalSeconds / 60n;
    const minutes = totalMinutes % 60n;
    const totalHours = totalMinutes / 60n;
    const hours = totalHours % 24n;
    const days = totalHours / 24n;

    const parts: string[] = [];
    if (days > 0n) parts.push(`${days}d`);
    if (hours > 0n) parts.push(`${hours}h`);
    if (minutes > 0n) parts.push(`${minutes}m`);
    if (seconds > 0n || milliseconds > 0n) {
        if (milliseconds > 0n) {
            parts.push(`${seconds}.${milliseconds.toString().padStart(3, '0')}s`);
        } else {
            parts.push(`${seconds}s`);
        }
    }

    if (parts.length === 0) return '0s';
    return (isNegative ? '-' : '') + parts.join(' ');
}

/// The items of a list, struct or map that show, the rest is counted
const MAX_ITEMS = 5;

/// Join the first items of a list, struct or map
function formatItems(length: number, formatItem: (i: number) => string): string {
    const items = Array.from({ length: Math.min(length, MAX_ITEMS) }, (_, i) => formatItem(i));
    if (length > MAX_ITEMS) items.push(`... +${length - MAX_ITEMS} more`);
    return items.join(', ');
}

/// The formatter of the items of a list, struct or map: by their type like a cell, but texts are quoted and numbers have
/// no separators of thousands, which would read like the ones between the items
function makeItemFormatter(field: arrow.Field, logger?: LoggerLike): (value: unknown) => string {
    if (arrow.DataType.isInt(field.type) || arrow.DataType.isFloat(field.type)) return value => String(value);
    const { format } = makeArrowValueFormatter(field, logger);
    return value => value == null ? 'null' : typeof value === 'string' ? `"${value}"` : format(value) ?? '';
}

/// The types whose raw values can't be read, e.g. the words of a decimal, the JSON tree shows their text in the grid
const JSON_TEXT_TYPES = new Set([
    arrow.Type.Decimal, arrow.Type.Date, arrow.Type.Timestamp, arrow.Type.Time, arrow.Type.Duration, arrow.Type.Interval,
    arrow.Type.Binary, arrow.Type.LargeBinary, arrow.Type.FixedSizeBinary,
]);

/// The conversion of the values of a field, built once for all items of a list
function makeJsonConverter(field: arrow.Field): (value: unknown) => unknown {
    const { type } = field;
    let convert: (value: unknown) => unknown = value => value;
    if (arrow.DataType.isDictionary(type)) {
        return makeJsonConverter(new arrow.Field(field.name, type.dictionary));
    } else if (isArrowListType(type)) {
        const item = makeJsonConverter((type as arrow.List).children[0]);
        convert = value => Array.from(value as arrow.Vector, item);
    } else if (arrow.DataType.isStruct(type)) {
        const items = type.children.map(makeJsonConverter);
        convert = value => Object.fromEntries(Array.from(value as Iterable<[string, unknown]>, ([name, item], i) => [name, items[i](item)]));
    } else if (arrow.DataType.isMap(type)) {
        const [toKey, toValue] = type.children[0].type.children.map(makeJsonConverter);
        convert = value => Object.fromEntries(Array.from(value as Iterable<[unknown, unknown]>, ([key, item]) => [String(toKey(key)), toValue(item)]));
    } else if (JSON_TEXT_TYPES.has(type.typeId)) {
        convert = makeArrowValueFormatter(field).format;
    }
    return value => value == null ? null : convert(value);
}

/// Convert a nested value of Arrow (the Vector of a list, the row of a struct or a map) into arrays and objects for the
/// JSON tree viewer, by its type: decimals, dates, times, intervals and bytes as their text in the grid, numbers,
/// booleans, texts and nulls as they are. BigInts stay, the viewer renders them.
export function arrowValueToJson(value: unknown, type: arrow.DataType): unknown {
    return makeJsonConverter(new arrow.Field('', type))(value);
}

export function isArrowListType(type: arrow.DataType): boolean {
    return type.typeId === arrow.Type.List || type.typeId === arrow.Type.FixedSizeList;
}

export function isArrowStructuredType(type: arrow.DataType): boolean {
    return isArrowListType(type) || type.typeId === arrow.Type.Struct;
}

/// Format binary data as hex string
function formatBinary(data: Uint8Array): string {
    const maxBytes = 32; // Limit display length
    const bytes = data.slice(0, maxBytes);
    const hex = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
    if (data.length > maxBytes) {
        return `0x${hex}... (+${data.length - maxBytes} bytes)`;
    }
    return `0x${hex}`;
}

/// Format time value (time of day) to a string
function formatTime(value: number | bigint, unit: arrow.TimeUnit): string {
    // The nanoseconds of a day are a safe integer
    let totalMs = Number(value);
    switch (unit) {
        case arrow.TimeUnit.SECOND:
            totalMs *= 1000;
            break;
        case arrow.TimeUnit.MICROSECOND:
            totalMs /= 1000;
            break;
        case arrow.TimeUnit.NANOSECOND:
            totalMs /= 1000000;
            break;
    }

    const hours = Math.floor(totalMs / 3600000);
    const minutes = Math.floor((totalMs % 3600000) / 60000);
    const seconds = Math.floor((totalMs % 60000) / 1000);
    const ms = Math.floor(totalMs % 1000);

    if (ms > 0) {
        return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}.${ms.toString().padStart(3, '0')}`;
    }
    return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}

/// Format an interval, Arrow reads the parts of its unit: years and months, days and milliseconds, or months, days and
/// the two halves of the nanoseconds
function formatInterval(value: Int32Array, unit: arrow.IntervalUnit): string {
    const [months, days, nanoseconds] =
        unit === arrow.IntervalUnit.YEAR_MONTH ? [value[0] * 12 + value[1], 0, 0n]
            : unit === arrow.IntervalUnit.DAY_TIME ? [0, value[0], BigInt(value[1]) * 1_000_000n]
                : [value[0], value[1], (BigInt(value[3]) << 32n) | BigInt(value[2] >>> 0)];
    const milliseconds = nanoseconds / 1_000_000n;
    const parts = [
        [Math.trunc(months / 12), 'y'],
        [months % 12, 'mo'],
        [days, 'd'],
        milliseconds !== 0n ? [milliseconds, 'ms'] : [nanoseconds, 'ns'],
    ];
    return parts.filter(([count]) => Number(count) !== 0).map(([count, name]) => `${count}${name}`).join(' ') || '0';
}

export interface ArrowColumnFormatter {
    /// The value of a row of a batch, the table formatter finds the batch of a row
    getValue(batch: number, row: number): (string | null);
}

/// A per-value formatter for a single Arrow field: maps a (non-null) cell value to its display string.
export interface ArrowValueFormatter {
    /// Format a single cell value. Callers pass the raw Arrow value; `null`/`undefined` map to null.
    format: (value: unknown) => string | null;
}

/// Format an epoch-millisecond count as a date, or as the plain count beyond the range of dates
function formatEpochMilliseconds(format: Intl.DateTimeFormat, value: number | bigint): string {
    const date = new Date(Number(value));
    return Number.isNaN(date.getTime()) ? value.toString() : format.format(date);
}

/// Did Arrow JS refuse to read an Int64 value beyond the safe integers as a number?
function isUnsafeIntegerConversion(error: unknown): boolean {
    return error instanceof TypeError && String(error).includes('not safe to convert');
}

/// Read the raw Int64 value of a row, for values that Arrow JS refuses to convert
function readRawInt64(column: arrow.Vector, row: number): bigint | null {
    for (const chunk of column.data) {
        if (row >= chunk.length) {
            row -= chunk.length;
            continue;
        }
        const i = chunk.offset + row;
        const isValid = chunk.nullCount === 0 ||
            (chunk.nullBitmap != null && (chunk.nullBitmap[i >> 3] & (1 << (i & 7))) !== 0);
        if (!isValid) return null;
        return new DataView(chunk.values.buffer, chunk.values.byteOffset).getBigInt64(i * 8, true);
    }
    return null;
}

/// A formatter of the values of a column, it gets no nulls
type ValueFormatter = (o: unknown) => null | string;

/// The formatter of a column of one Arrow type, the visitor of Arrow reads the values of that type from its vectors
function ofValues<V>(format: (v: V) => null | string): ValueFormatter {
    return format as ValueFormatter;
}

/// Build a value formatter for an Arrow field. This is the single source of truth for how each
/// Arrow type renders as text — `ArrowTextColumnFormatter` uses it per column, and callers that
/// need to format an individual cell reuse it directly instead of hand-rolling per-type
/// stringification.
export function makeArrowValueFormatter(field: arrow.Field, logger?: LoggerLike): ArrowValueFormatter {
    // The default: an unknown/unsupported type renders as empty text.
    let formatter: ValueFormatter = _ => "";

    switch (field.type.typeId) {
        case arrow.Type.Int:
        case arrow.Type.Int16:
        case arrow.Type.Int32:
        case arrow.Type.Int64:
        case arrow.Type.Float:
        case arrow.Type.Float16:
        case arrow.Type.Float32:
        case arrow.Type.Float64: {
            const fmt = Intl.NumberFormat('en-US');
            formatter = ofValues((v: number) => fmt.format(v));
            break;
        }
        case arrow.Type.Decimal: {
            const decimalType = field.type as arrow.Decimal;
            formatter = ofValues((v: Uint32Array) => {
                const i = Int128.decodeLE(v);
                return Decimal128.format(i, decimalType.scale);
            });
            break;
        }
        case arrow.Type.Utf8:
        case arrow.Type.LargeUtf8:
            formatter = ofValues((v: string) => v || null);
            break;
        case arrow.Type.Bool: {
            formatter = ofValues((v: boolean) => v ? 'true' : 'false');
            break;
        }
        case arrow.Type.Null: {
            formatter = () => null;
            break;
        }
        case arrow.Type.Binary:
        case arrow.Type.LargeBinary:
        case arrow.Type.FixedSizeBinary: {
            formatter = ofValues((v: Uint8Array) => formatBinary(v));
            break;
        }
        case arrow.Type.Time:
        case arrow.Type.TimeSecond:
        case arrow.Type.TimeMillisecond:
        case arrow.Type.TimeMicrosecond:
        case arrow.Type.TimeNanosecond: {
            const timeType = field.type as arrow.Time;
            formatter = ofValues((v: number | bigint) => formatTime(v, timeType.unit));
            break;
        }
        case arrow.Type.Timestamp:
        case arrow.Type.TimestampSecond:
        case arrow.Type.TimestampMillisecond:
        case arrow.Type.TimestampMicrosecond:
        case arrow.Type.TimestampNanosecond: {
            // Arrow's GetVisitor already normalizes every timestamp unit to milliseconds when a
            // value is read (seconds ×1000, micro ÷1000, nano ÷1e6). The value handed to us is
            // therefore always an epoch-millisecond count regardless of `type.unit`; applying a
            // second per-unit conversion here would double-scale it (e.g. microsecond `now()`
            // rendered as 1970). Just interpret the value as milliseconds.
            // Without a zone in its type, a timestamp is its wall clock as if that were UTC.
            const timeZone = (field.type as arrow.Timestamp).timezone ? undefined : 'UTC';
            const fmt = Intl.DateTimeFormat('en-US', { dateStyle: 'short', timeStyle: 'medium', timeZone });
            formatter = ofValues((v: number | bigint) => formatEpochMilliseconds(fmt, v));
            break;
        }
        case arrow.Type.DateMillisecond:
        case arrow.Type.DateDay:
        case arrow.Type.Date: {
            // A date is the midnight of its day in UTC
            const fmt = Intl.DateTimeFormat('en-US', {
                weekday: 'short',
                day: 'numeric',
                month: 'short',
                year: 'numeric',
                timeZone: 'UTC',
            });
            formatter = ofValues((v: number | bigint) => formatEpochMilliseconds(fmt, v));
            break;
        }
        case arrow.Type.Duration:
        case arrow.Type.DurationSecond:
        case arrow.Type.DurationMillisecond:
        case arrow.Type.DurationMicrosecond:
        case arrow.Type.DurationNanosecond: {
            const durationType = field.type as arrow.Duration;
            formatter = ofValues((v: bigint) => formatDuration(v, durationType.unit));
            break;
        }
        case arrow.Type.List:
        case arrow.Type.FixedSizeList: {
            const item: arrow.Field = (field.type as arrow.List).children[0];
            const formatItem = makeItemFormatter(item, logger);
            // A list of floats is often a vector of many digits
            const formatValue = (v: unknown) => typeof v === 'number' && arrow.DataType.isFloat(item.type) && !Number.isInteger(v) ? v.toFixed(4) : formatItem(v);
            formatter = ofValues((v: arrow.Vector) => `[${formatItems(v.length, i => formatValue(v.get(i)))}]`);
            break;
        }
        case arrow.Type.Struct: {
            const formatValues = (field.type as arrow.Struct).children.map(child => makeItemFormatter(child, logger));
            formatter = ofValues((v: Iterable<[string, unknown]>) => {
                const entries = [...v];
                return `{${formatItems(entries.length, i => `${entries[i][0]}: ${formatValues[i](entries[i][1])}`)}}`;
            });
            break;
        }
        case arrow.Type.Map: {
            const [formatKey, formatValue] = (field.type as arrow.Map_).children[0].type.children.map(child => makeItemFormatter(child, logger));
            formatter = ofValues((v: Iterable<[unknown, unknown]>) => {
                const entries = [...v];
                return `{${formatItems(entries.length, i => {
                    const [key, value] = entries[i];
                    return `${typeof key === 'string' ? key : formatKey(key)}: ${formatValue(value)}`;
                })}}`;
            });
            break;
        }
        case arrow.Type.Interval:
        case arrow.Type.IntervalDayTime:
        case arrow.Type.IntervalYearMonth:
        case arrow.Type.IntervalMonthDayNano: {
            const { unit } = field.type as arrow.Interval;
            formatter = ofValues((v: Int32Array) => formatInterval(v, unit));
            break;
        }
        case arrow.Type.Union:
        case arrow.Type.DenseUnion:
        case arrow.Type.SparseUnion: {
            formatter = (v: unknown) => {
                if (typeof v === 'string') return v;
                if (typeof v === 'number' || typeof v === 'bigint') return String(v);
                return JSON.stringify(v);
            };
            break;
        }
        case arrow.Type.Dictionary:
            // Arrow reads the value that the key names, it formats by its own type
            return makeArrowValueFormatter(new arrow.Field(field.name, (field.type as arrow.Dictionary).dictionary), logger);
        default:
            logger?.warn("unsupport column type in Arrow text formatter", {
                typeId: field.type.toString(),
                field: field.name.toString(),
            }, LOG_CTX);
            break;
    }

    return { format: (v: unknown) => (v == null ? null : formatter(v)) };
}

export class ArrowTextColumnFormatter implements ArrowColumnFormatter {
    readonly logger: LoggerLike;
    readonly columnId: number;
    readonly batches: arrow.RecordBatch[];
    /// The texts of the rows that were read, per batch
    readonly batchValues: (string | null)[][];
    formatter: ValueFormatter;

    public constructor(
        logger: LoggerLike,
        columnId: number,
        schema: arrow.Schema,
        batches: arrow.RecordBatch[]
    ) {
        this.logger = logger;
        this.columnId = columnId;
        this.batches = batches;
        this.batchValues = batches.map(() => []);

        // Setup the formatter (shared with single-value callers via makeArrowValueFormatter).
        const valueFormatter = makeArrowValueFormatter(schema.fields[columnId], logger);
        this.formatter = valueFormatter.format;
    }

    public getValue(batch: number, row: number): string | null {
        const values = this.batchValues[batch];
        if (row in values) {
            return values[row];
        }

        const column = this.batches[batch].getChildAt(this.columnId)!;
        let raw: unknown;
        try {
            raw = column.get(row);
        } catch (e) {
            if (!isUnsafeIntegerConversion(e)) throw e;
            raw = readRawInt64(column, row);
        }
        const text = raw == null ? null : (this.formatter(raw) || '');
        values[row] = text;
        return text;
    }
}

export class ArrowTableFormatter {
    /// The formatters for the individual columns
    columns: ArrowColumnFormatter[];
    /// Stores the offsets of a batch
    batchOffsets: Uint32Array;

    public constructor(schema: arrow.Schema, batches: arrow.RecordBatch[], logger: LoggerLike) {
        // Resolve the starting offset for all batches
        const batchOffsets = new Uint32Array(batches.length);
        let numRows = 0;
        for (let i = 0; i < batches.length; ++i) {
            batchOffsets[i] = numRows;
            numRows += batches[i].numRows;
        }
        const columns: ArrowColumnFormatter[] = [];
        for (let i = 0; i < schema.fields.length; ++i) {
            const renderer = new ArrowTextColumnFormatter(logger, i, schema, batches);
            columns.push(renderer);
        }
        this.columns = columns;
        this.batchOffsets = batchOffsets;
    }

    public getValue(row: number, column: number): (string | null) {
        // The last batch that starts at or before the row, empty batches before it start there as well
        let batch = 0;
        while (this.batchOffsets[batch + 1] <= row) ++batch;
        const indexInBatch = row - this.batchOffsets[batch];
        return this.columns[column].getValue(batch, indexInBatch);
    }
}

export function dataTypeToString(t: arrow.DataType): string {
    switch (t.typeId) {
        case arrow.Type.Decimal: {
            const d = t as arrow.Decimal;
            return `Decimal(${d.precision},${d.scale})`;
        }
        case arrow.Type.Timestamp: {
            const ts = t as arrow.Timestamp;
            let unit = "";
            switch (ts.unit) {
                case arrow.TimeUnit.SECOND:
                    unit = "s";
                    break;
                case arrow.TimeUnit.MILLISECOND:
                    unit = "ms";
                    break;
                case arrow.TimeUnit.MICROSECOND:
                    unit = "us";
                    break;
                case arrow.TimeUnit.NANOSECOND:
                    unit = "ns";
                    break;
            }
            return `Timestamp(${unit})`;
        }
        case arrow.Type.Utf8:
            return `Text`;
        default:
            return t.toString();
    }
}
