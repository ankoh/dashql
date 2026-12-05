import { WorkbookInputControl, workbookInputControl, type WorkbookInput } from '@akohn/dashql/platform/workbook/workbook_inputs';

/// A value that a time input offers in its list, in the form of its control: `7 day` for an interval, `2026-11-27` for
/// a date, `2026-11-27 00:00:00` for a timestamp. The core makes the literal of it like of a typed value.
export interface WorkbookInputPreset {
    value: string;
    /// The row of the list, e.g. `7 days` or `7 days ago`
    label: string;
    /// The date of a preset relative to today, written beside the label
    detail?: string;
}

/// The lengths of the presets of an interval in days
const INTERVAL_DAYS = [1, 7, 30, 90];
/// The days before today of the presets of a date or a timestamp
const DAYS_AGO = [0, 7, 30, 90];

/// Is the input a time, a date, a timestamp or an interval? The filter row puts it first and offers presets.
export function isTimeControl(control: WorkbookInputControl): boolean {
    return control === WorkbookInputControl.Date || control === WorkbookInputControl.Timestamp || control === WorkbookInputControl.Interval;
}

/// The date of a day in the time zone of the browser, `2026-11-27`
function localDate(day: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

/// The presets of the control of a time input, relative to `now` in the time zone of the browser. An interval offers
/// 1, 7, 30 and 90 days, a date today and 7, 30 and 90 days ago, a timestamp the start of those days. Other controls
/// have none.
export function workbookInputPresets(control: WorkbookInputControl, now: Date): WorkbookInputPreset[] {
    switch (control) {
        case WorkbookInputControl.Interval:
            return INTERVAL_DAYS.map(days => ({ value: `${days} day`, label: days === 1 ? '1 day' : `${days} days` }));
        case WorkbookInputControl.Date:
        case WorkbookInputControl.Timestamp:
            return DAYS_AGO.map(days => {
                const date = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days));
                return {
                    value: control === WorkbookInputControl.Timestamp ? `${date} 00:00:00` : date,
                    label: days === 0 ? 'Today' : `${days} days ago`,
                    detail: date,
                };
            });
        default:
            return [];
    }
}

/// The inputs in the order of the filter row: the time inputs first, then the others, both in workbook order
export function filterRowOrder(inputs: readonly WorkbookInput[]): WorkbookInput[] {
    const time = inputs.filter(input => isTimeControl(workbookInputControl(input.type)));
    return time.length === 0 ? [...inputs] : [...time, ...inputs.filter(input => !time.includes(input))];
}

/// The value of a time input as the trigger of its list shows it: an interval with its unit in the plural, `30 days`,
/// a date or a timestamp as it is
export function timeInputLabel(control: WorkbookInputControl, value: string): string {
    if (control !== WorkbookInputControl.Interval) return value;
    const { amount, unit } = splitInterval(value);
    if (amount.length === 0 || unit == null) return value;
    return `${amount} ${unit}${Number(amount) === 1 ? '' : 's'}`;
}

/// The amount and the unit of the value of an interval, `3 day`, the unit in lower case, null without one
export function splitInterval(value: string): { amount: string; unit: string | null } {
    const match = /^\s*(\S*)\s+(\S+)\s*$/.exec(value);
    return match == null ? { amount: value.trim(), unit: null } : { amount: match[1], unit: match[2].toLowerCase() };
}
