import { vi } from 'vitest';

/// Format dates as on a machine in a time zone, until the mocks are restored: a format without a zone of its own takes
/// this one instead of the one of the machine that runs the test
export function mockTimeZone(timeZone: string): void {
    const { DateTimeFormat } = Intl;
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locales, options) {
        return new DateTimeFormat(locales, { ...options, timeZone: options?.timeZone ?? timeZone });
    });
}
