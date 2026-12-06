import * as React from 'react';
import * as core from '@akohn/dashql';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

import { WorkbookInputFilter } from './workbook_input_filter.js';
import { filterRowOrder } from './workbook_input_presets.js';
import { WorkbookReadOnlyContext } from '../workbook_read_only.js';
import type { WorkbookInput, WorkbookInputType } from '@akohn/dashql/platform/workbook/workbook_inputs';

const SqlTypeKind = core.buffers.analyzer.SqlTypeKind;

function inputType(kind: core.buffers.analyzer.SqlTypeKind, sql: string): WorkbookInputType {
    return { kind, sql, arrayDimensions: 0, withTimeZone: false, cast: false, known: true };
}

function input(name: string, type: WorkbookInputType, value: string | null, literal: string | null): WorkbookInput {
    return { name, type, value, literal, consumers: [], warnings: [] };
}

const span = (value: string | null) => input('span', inputType(SqlTypeKind.INTERVAL, 'interval'), value,
    value == null ? null : `interval '${value.split(' ')[0]}' ${value.split(' ')[1]}`);
const since = (value: string | null) => input('since', inputType(SqlTypeKind.DATE, 'date'), value, value == null ? null : `date '${value}'`);
const from = (value: string) => input('from', inputType(SqlTypeKind.TIMESTAMP, 'timestamp'), value, `timestamp '${value}'`);
const min = input('min', inputType(SqlTypeKind.INT8, 'bigint'), '3', '3');

/// The literal of a value like the core makes it for the type of the input
function literalOf(target: WorkbookInput, value: string): { literal: string } | { error: string } {
    switch (target.type.kind) {
        case SqlTypeKind.INTERVAL: {
            const match = /^(-?\d+) (year|month|day|hour|minute|second)$/.exec(value);
            return match == null ? { error: `no interval: ${value}` } : { literal: `interval '${match[1]}' ${match[2]}` };
        }
        case SqlTypeKind.DATE:
            return /^\d{4}-\d{2}-\d{2}$/.test(value) ? { literal: `date '${value}'` } : { error: `no date: ${value}` };
        case SqlTypeKind.TIMESTAMP:
            return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(value) ? { literal: `timestamp '${value}'` } : { error: `no timestamp: ${value}` };
        default:
            return /^-?\d+$/.test(value) ? { literal: value } : { error: `no number: ${value}` };
    }
}

describe('WorkbookInputFilter', () => {
    let container: HTMLDivElement;
    let root: Root;
    const onCommit = vi.fn();

    beforeEach(() => {
        onCommit.mockReset();
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    const render = (target: WorkbookInput) => act(() => root.render(<WorkbookInputFilter input={target} literalOf={literalOf} onCommit={onCommit} />));
    const trigger = (name: string) => container.querySelector<HTMLButtonElement>(`button[data-workbook-input="${name}"]`);
    const list = () => document.querySelector<HTMLElement>('[data-testid="workbook-input-presets"]');
    const options = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="workbook-input-presets"] [role="option"]')];
    const option = (value: string) => document.querySelector<HTMLButtonElement>(`[data-testid="workbook-input-presets"] [role="option"][data-item="${value}"]`)!;
    const selected = () => options().filter(o => o.getAttribute('aria-selected') === 'true').map(o => o.dataset.item);

    it('opens the presets of an interval and marks the value', () => {
        render(span('30 day'));
        expect(trigger('span')!.textContent).toContain('30 days');
        expect(list()).toBeNull();

        act(() => trigger('span')!.click());
        expect(options().map(o => o.textContent)).toEqual(['1 day', '7 days', '30 days', '90 days']);
        expect(selected()).toEqual(['30 day']);
        // Only the picked row has the check
        expect(option('30 day').querySelector('svg')).not.toBeNull();
        expect(option('7 day').querySelector('svg')).toBeNull();
    });

    it('applies the literal of a picked interval and closes the list', () => {
        render(span('30 day'));
        act(() => trigger('span')!.click());
        act(() => option('7 day').click());
        expect(onCommit).toHaveBeenCalledTimes(1);
        expect(onCommit).toHaveBeenLastCalledWith('span', "interval '7' day");
        expect(list()).toBeNull();
    });

    it('opens no presets in a read-only workbook', () => {
        act(() => root.render(
            <WorkbookReadOnlyContext.Provider value={true}>
                <WorkbookInputFilter input={span('30 day')} literalOf={literalOf} onCommit={onCommit} />
            </WorkbookReadOnlyContext.Provider>,
        ));
        expect(trigger('span')!.disabled).toBe(true);
        expect(trigger('span')!.textContent).toContain('30 days');
        act(() => trigger('span')!.click());
        expect(list()).toBeNull();
    });

    it('writes nothing when the picked preset is the value', () => {
        render(span('30 day'));
        act(() => trigger('span')!.click());
        act(() => option('30 day').click());
        expect(onCommit).not.toHaveBeenCalled();
    });

    describe('on a fixed day', () => {
        beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 4, 15, 30) }));
        afterEach(() => vi.useRealTimers());

        it('offers today and 7, 30 and 90 days ago for a date', () => {
            render(since('2026-11-27'));
            expect(trigger('since')!.textContent).toContain('2026-11-27');
            act(() => trigger('since')!.click());
            expect(options().map(o => o.dataset.item)).toEqual(['2026-12-04', '2026-11-27', '2026-11-04', '2026-09-05']);
            expect(options()[0].textContent).toContain('Today');
            expect(options()[1].textContent).toContain('7 days ago');
            expect(selected()).toEqual(['2026-11-27']);

            act(() => option('2026-11-04').click());
            expect(onCommit).toHaveBeenLastCalledWith('since', "date '2026-11-04'");
        });

        it('offers the start of those days for a timestamp', () => {
            render(from('2026-12-01 08:15:00'));
            act(() => trigger('from')!.click());
            expect(options().map(o => o.dataset.item)).toEqual(['2026-12-04 00:00:00', '2026-11-27 00:00:00', '2026-11-04 00:00:00', '2026-09-05 00:00:00']);
            expect(selected()).toEqual([]);
            act(() => option('2026-12-04 00:00:00').click());
            expect(onCommit).toHaveBeenLastCalledWith('from', "timestamp '2026-12-04 00:00:00'");
        });

        it('marks an unset date and applies a preset', () => {
            render(since(null));
            expect(trigger('since')!.hasAttribute('data-unset')).toBe(true);
            act(() => trigger('since')!.click());
            expect(selected()).toEqual([]);
            act(() => option('2026-12-04').click());
            expect(onCommit).toHaveBeenLastCalledWith('since', "date '2026-12-04'");
        });
    });

    it('edits a custom value in the footer of the list', () => {
        render(span('30 day'));
        act(() => trigger('span')!.click());
        const amount = list()!.querySelector<HTMLInputElement>('input[aria-label="Value of :span"]')!;
        expect(amount.value).toBe('30');
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(amount, '12');
            amount.dispatchEvent(new Event('input', { bubbles: true }));
        });
        act(() => { amount.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
        expect(onCommit).toHaveBeenLastCalledWith('span', "interval '12' day");
    });

    it('edits another input in place', () => {
        render(min);
        expect(trigger('min')).toBeNull();
        const field = container.querySelector<HTMLInputElement>('[data-workbook-input="min"] input[aria-label="Value of :min"]')!;
        expect(field.value).toBe('3');
    });
});

describe('filterRowOrder', () => {
    it('puts the time inputs first and keeps the workbook order otherwise', () => {
        const region = input('region', inputType(SqlTypeKind.TEXT, 'text'), 'EU', "'EU'");
        const order = filterRowOrder([min, since('2026-11-01'), region, span('7 day')]).map(i => i.name);
        expect(order).toEqual(['since', 'span', 'min', 'region']);
    });
});
