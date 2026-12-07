import * as arrow from 'apache-arrow';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ComputationColumnGroup } from '@akohn/dashql';
import { ORDINAL_COLUMN, ROWNUMBER_COLUMN, STRING_COLUMN } from '@akohn/dashql/platform/compute/computation_types';
import { tableFromArrays, vectorFromArray } from '@akohn/dashql/platform/testing/arrow_fixtures';
import { TestLogger } from '@akohn/dashql/platform/testing/test_logger';

import { LoggerContext } from '../../logger.js';
import { mockTableComputation, valueColumn } from '../../testing/computation_mocks.js';
import { fakeComputationModel } from '../../testing/fake_models.js';
import { act, waitForRender } from '../../testing/react_act.js';
import { createTestRoot } from '../../testing/react_root.js';
import { DataTable, TableColumnHeader, type CellDetailProps } from './data_table.js';

// The data table on its own: a model of a computation and nothing of a runtime or an app, the way another host shows it

/// A computation of the table 1 with an ordinal column `id`, a string column `name` and the row numbers last, like
/// the numbered table of a computation and the windows that the core reads
function nameTable() {
    const numbers = tableFromArrays({ id: Int32Array.from([7, 8, 9]), rownum: Int32Array.from([1, 2, 3]) });
    // Plain text, the fixtures would encode strings as a dictionary
    const table = new arrow.Table({
        id: numbers.getChild('id')!,
        name: vectorFromArray(['alpha', 'beta', 'gamma'], new arrow.Utf8()),
        rownum: numbers.getChild('rownum')!,
    });
    const columnGroups: ComputationColumnGroup[] = [
        { type: ROWNUMBER_COLUMN, value: { rowNumberFieldName: 'rownum' } },
        { type: ORDINAL_COLUMN, value: valueColumn('id', 'Int32', { inputFieldNullable: false }) },
        { type: STRING_COLUMN, value: valueColumn('name', 'Utf8') },
    ];
    const computation = mockTableComputation(columnGroups, { dataTableRows: 3 });
    return fakeComputationModel(computation, new Map([[1, table]]));
}

/// A computation of the table 1 that names two columns alike, e.g. `SELECT id, id`, before its import finished: the
/// computation has the unique names of the import already, the table is the result with its own names
function repeatedNameTable() {
    const ids = [Int32Array.from([7, 8]), Int32Array.from([70, 80])].map(values => vectorFromArray(values));
    const schema = new arrow.Schema(ids.map(column => new arrow.Field('id', column.type, false)));
    const children = ids.map(column => column.data[0]);
    const data = arrow.makeData({ type: new arrow.Struct(schema.fields), length: 2, nullCount: 0, children });
    const table = new arrow.Table(schema, [new arrow.RecordBatch(schema, data)]);
    const dataTableFields = ['id', 'id_1'];
    const columnGroups = dataTableFields.map((name): ComputationColumnGroup => (
        { type: ORDINAL_COLUMN, value: valueColumn(name, 'Int32', { inputFieldNullable: false }) }
    ));
    const computation = mockTableComputation(columnGroups, { dataTableRows: 2, dataTableFields, dataFrame: null, rowNumberColumnName: null });
    // The rows are read once the import finished
    return fakeComputationModel(computation, new Map([[1, table]]), { readRows: vi.fn(() => new Promise<never>(() => {})) });
}

/// A computation of the table 1 with 10000 numbered rows of an ordinal column `id`
function largeTable() {
    const rows = 10_000;
    const table = tableFromArrays({
        id: Int32Array.from({ length: rows }, (_, i) => i * 10),
        rownum: Int32Array.from({ length: rows }, (_, i) => i + 1),
    });
    const columnGroups: ComputationColumnGroup[] = [
        { type: ROWNUMBER_COLUMN, value: { rowNumberFieldName: 'rownum' } },
        { type: ORDINAL_COLUMN, value: valueColumn('id', 'Int32', { inputFieldNullable: false }) },
    ];
    const computation = mockTableComputation(columnGroups, { dataTableRows: rows });
    return fakeComputationModel(computation, new Map([[1, table]]));
}

describe('DataTable', () => {
    let root: ReturnType<typeof createTestRoot>;
    beforeEach(() => {
        root = createTestRoot();
        root.container.style.width = '600px';
        root.container.style.height = '300px';
    });
    afterEach(() => root.unmount());

    function render(element: React.ReactElement) {
        return root.render(<LoggerContext.Provider value={new TestLogger()}>{element}</LoggerContext.Provider>);
    }

    it('shows the rows of the table of a model', async () => {
        const model = nameTable();
        await render(<DataTable model={model} columnHeader={TableColumnHeader.OnlyColumnName} fillHeight />);
        // The grid renders its rows once it measured its host, the headers in portals after it
        await waitForRender(() => {
            const text = root.container.textContent ?? '';
            for (const value of ['id', 'name', 'alpha', 'beta', 'gamma', '9']) {
                expect(text).toContain(value);
            }
        });
    });

    it('shows the columns of a result that names two alike while it is imported', async () => {
        await render(<DataTable model={repeatedNameTable()} columnHeader={TableColumnHeader.WithColumnPlots} fillHeight />);
        await waitForRender(() => {
            expect(root.container.querySelectorAll('button[aria-label^="Sort id"]')).toHaveLength(2);
        });
    });

    it('reads the rows around the rendered rows and no others', async () => {
        const model = largeTable();
        await render(<DataTable model={model} columnHeader={TableColumnHeader.OnlyColumnName} fillHeight />);
        await waitForRender(() => {
            expect(root.container.textContent).toContain('90');
        });
        // One window from the first row: the rendered rows and the margin below them, far fewer than the table has
        expect(model.readRows).toHaveBeenCalled();
        const [offset, limit] = vi.mocked(model.readRows).mock.calls.at(-1)!;
        expect(offset).toBe(0);
        expect(limit).toBeLessThan(500);
        expect(root.container.textContent).not.toContain('99990');
    });

    it('shows placeholders in the cells of the rows that a read still loads', async () => {
        const model = nameTable();
        let resolve: () => void = () => {};
        const loaded = new Promise<void>(done => { resolve = done; });
        const read = model.readRows;
        const readRows = vi.mocked(read).getMockImplementation()!;
        vi.mocked(read).mockImplementationOnce(async (offset, limit) => {
            await loaded;
            return readRows(offset, limit);
        });
        await render(<DataTable model={model} columnHeader={TableColumnHeader.OnlyColumnName} fillHeight />);
        await waitForRender(() => {
            expect(root.container.querySelectorAll('[data-loading]').length).toBeGreaterThan(0);
        });
        expect(root.container.textContent).not.toContain('alpha');
        act(() => resolve());
        await waitForRender(() => {
            expect(root.container.textContent).toContain('alpha');
        });
        expect(root.container.querySelector('[data-loading]')).toBeNull();
    });

    it('shows why a read of the rows failed and reads them again on a click', async () => {
        const model = nameTable();
        const read = model.readRows;
        vi.mocked(read).mockRejectedValueOnce(new Error('the result of the table 1 is not analyzed'));
        const footerRow = () => root.container.querySelector<HTMLElement>('[data-testid="data-table-rows-failed"]');
        await render(<DataTable model={model} columnHeader={TableColumnHeader.OnlyColumnName} fillHeight />);
        // No empty cells without a word: the grid says why it has no rows and reads them no more on its own
        await waitForRender(() => {
            expect(footerRow()?.textContent).toContain('the result of the table 1 is not analyzed');
        });
        const calls = vi.mocked(read).mock.calls.length;
        expect(root.container.textContent).not.toContain('alpha');
        // The cells don't load any more
        expect(root.container.querySelector('[data-loading]')).toBeNull();
        act(() => footerRow()!.click());
        await waitForRender(() => {
            expect(root.container.textContent).toContain('alpha');
        });
        expect(vi.mocked(read).mock.calls.length).toBe(calls + 1);
        expect(footerRow()).toBeNull();
    });

    it('asks the model to order by a column', async () => {
        const model = nameTable();
        await render(<DataTable model={model} columnHeader={TableColumnHeader.OnlyColumnName} fillHeight />);
        await waitForRender(() => {
            expect(root.container.querySelector('button[aria-label^="Sort name"]')).not.toBeNull();
        });
        const sort = root.container.querySelector<HTMLButtonElement>('button[aria-label^="Sort name"]');
        act(() => sort!.click());
        expect(model.dispatch).toHaveBeenCalledWith(expect.objectContaining({ kind: 'orderBy' }));
    });

    it('shows the rows that a preview leaves out in place, or opens the full table without a host that can', async () => {
        const model = nameTable();
        const onShowTable = vi.fn();
        const onShowMoreRows = vi.fn();
        const onShowFewerRows = vi.fn();
        const footerRow = (testId: string) => root.container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

        // The preview of the first row counts the two others, the row shows them in place
        await render(<DataTable model={model} maxRows={1} onShowTable={onShowTable} onShowMoreRows={onShowMoreRows} onShowFewerRows={onShowFewerRows} />);
        expect(footerRow('data-table-more-rows')?.textContent).toBe('2 more rows');
        expect(footerRow('data-table-fewer-rows')).toBeNull();
        act(() => footerRow('data-table-more-rows')!.click());
        expect(onShowMoreRows).toHaveBeenCalledTimes(1);
        expect(onShowTable).not.toHaveBeenCalled();

        // Without a host that shows them in place, the row opens the full table
        await render(<DataTable model={model} maxRows={1} onShowTable={onShowTable} />);
        act(() => footerRow('data-table-more-rows')!.click());
        expect(onShowTable).toHaveBeenCalledTimes(1);

        // All rows in place end with the row that shows fewer rows again
        await render(<DataTable model={model} fitHeight maxHeight={200} onShowTable={onShowTable} onShowMoreRows={onShowMoreRows} onShowFewerRows={onShowFewerRows} />);
        expect(footerRow('data-table-more-rows')).toBeNull();
        act(() => footerRow('data-table-fewer-rows')!.click());
        expect(onShowFewerRows).toHaveBeenCalledTimes(1);
    });

    it('reads a row that the window doesn\'t hold for the detail of a row, a closed detail stays closed', async () => {
        const model = largeTable();
        await render(<DataTable model={model} columnHeader={TableColumnHeader.OnlyColumnName} fillHeight />);
        const rowNumber = () => root.container.querySelector<HTMLElement>('[data-testid="data-table-row-number"][data-visible-row="0"]');
        // The row number shows once the window of the rows loaded, a click before would read the row on its own
        await waitForRender(() => expect(rowNumber()?.textContent).toBe('1'));
        const sheet = () => document.querySelector('[data-testid="data-table-row-detail"]');
        const title = () => sheet()?.querySelector('h2')?.textContent;
        const next = () => document.querySelector<HTMLButtonElement>('[data-testid="data-table-row-next"]')!;
        act(() => rowNumber()!.click());
        expect(title()).toBe('Row 1 of 10000');

        // The reads of single rows wait until the test lets them through
        const read = vi.mocked(model.readRows);
        const readRows = read.getMockImplementation()!;
        const pending: (() => void)[] = [];
        read.mockImplementation((offset, limit) => new Promise(resolve => pending.push(() => resolve(readRows(offset, limit)))));
        const reads = read.mock.calls.length;
        // Step down to the first row after the window, the rows of the window show at once
        for (let row = 0; row < 1000 && read.mock.calls.length === reads; ++row) {
            act(() => next().click());
        }
        const [offset, limit] = read.mock.calls.at(-1)!;
        expect(limit).toBe(1);
        expect(title()).toBe(`Row ${offset} of 10000`);
        act(() => pending.shift()!());
        await waitForRender(() => expect(title()).toBe(`Row ${offset + 1} of 10000`));

        // The next row is read too, the sheet closes before the read lands and stays closed
        act(() => next().click());
        expect(pending).toHaveLength(1);
        const landed = read.mock.results.at(-1)!.value;
        act(() => document.querySelector<HTMLButtonElement>('[data-testid="sheet-close"]')!.click());
        expect(sheet()).toBeNull();
        act(() => pending.shift()!());
        // Once the read landed, the update that it makes renders in a task of the Scheduler before the timer of the wait
        await landed;
        await waitForRender(() => expect(sheet()).toBeNull());
    });

    it('opens the detail of a cell in the slot of the host', async () => {
        const model = nameTable();
        const opened: CellDetailProps[] = [];
        const CellDetail = (props: CellDetailProps) => {
            if (props.isOpen) opened.push(props);
            return null;
        };
        await render(<DataTable model={model} columnHeader={TableColumnHeader.OnlyColumnName} fillHeight cellDetail={CellDetail} />);
        await waitForRender(() => {
            expect(Array.from(root.container.querySelectorAll('[role="gridcell"]')).some(element => element.textContent === 'beta')).toBe(true);
        });
        const cell = Array.from(root.container.querySelectorAll<HTMLElement>('[role="gridcell"]'))
            .find(element => element.textContent === 'beta');
        expect(cell).toBeDefined();
        act(() => cell!.click());
        expect(opened.at(-1)?.formattedValue).toBe('beta');
        expect(opened.at(-1)?.columnName).toBe('name');
    });
});
