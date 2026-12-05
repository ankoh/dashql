// What the chart modules share: the reads of Vega-Lite specs and the numbers and dates of their labels. Not an export
// of the package.

/// The milliseconds of a day
export const DAY_MS = 24 * 60 * 60 * 1000;

/// A fraction with three significant digits
export const SMALL_FORMAT = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3 });

/// Is a value of a spec an object, not an array?
export function isObject(value: unknown): value is Record<string, unknown> {
    return value != null && typeof value === 'object' && !Array.isArray(value);
}

/// The type of a mark, a mark is its type or an object with it
export function markType(mark: unknown): unknown {
    return isObject(mark) ? mark.type : mark;
}
