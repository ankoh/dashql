import * as React from 'react';
import { act } from '../../testing/react_act.js';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

import { CellHover, HoveredCellStore, useCellHover } from './hovered_cell.js';

describe('HoveredCellStore', () => {
    it('focuses the hovered cell and its row', () => {
        const store = new HoveredCellStore();
        expect(store.hoverOf(0, 0)).toBe(CellHover.None);
        store.setHovered(3, 1);
        expect(store.hoverOf(3, 1)).toBe(CellHover.Primary);
        expect(store.hoverOf(3, 2)).toBe(CellHover.Secondary);
        expect(store.hoverOf(2, 1)).toBe(CellHover.None);
        store.setHovered(null, null);
        expect(store.hoverOf(3, 1)).toBe(CellHover.None);
    });

    it('notifies only the previous and the next row', () => {
        const store = new HoveredCellStore();
        const rows = [vi.fn(), vi.fn(), vi.fn()];
        rows.forEach((listener, row) => store.subscribe(row, listener));

        store.setHovered(0, 0);
        expect(rows.map(l => l.mock.calls.length)).toEqual([1, 0, 0]);
        // The same cell again changes nothing
        store.setHovered(0, 0);
        expect(rows.map(l => l.mock.calls.length)).toEqual([1, 0, 0]);
        // Another cell of the same row notifies the row once
        store.setHovered(0, 1);
        expect(rows.map(l => l.mock.calls.length)).toEqual([2, 0, 0]);
        store.setHovered(2, 1);
        expect(rows.map(l => l.mock.calls.length)).toEqual([3, 0, 1]);
        store.setHovered(null, null);
        expect(rows.map(l => l.mock.calls.length)).toEqual([3, 0, 2]);
    });

    it('stops notifying after unsubscribing', () => {
        const store = new HoveredCellStore();
        const first = vi.fn();
        const second = vi.fn();
        const unsubscribeFirst = store.subscribe(1, first);
        const unsubscribeSecond = store.subscribe(1, second);
        unsubscribeFirst();
        store.setHovered(1, 0);
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledOnce();
        unsubscribeSecond();
        unsubscribeSecond();
        store.setHovered(null, null);
        expect(second).toHaveBeenCalledOnce();
    });
});

describe('useCellHover', () => {
    it('re-renders a cell when its focus changes', () => {
        const store = new HoveredCellStore();
        const focus: CellHover[] = [];
        const Cell = (props: { row: number; field: number }) => {
            focus.push(useCellHover(store, props.row, props.field));
            return null;
        };
        const container = document.createElement('div');
        const root = createRoot(container);
        act(() => root.render(<Cell row={1} field={2} />));
        expect(focus).toEqual([CellHover.None]);
        act(() => store.setHovered(1, 2));
        expect(focus[focus.length - 1]).toBe(CellHover.Primary);
        act(() => store.setHovered(1, 0));
        expect(focus[focus.length - 1]).toBe(CellHover.Secondary);
        const renders = focus.length;
        // Another row does not render the cell
        act(() => store.setHovered(4, 0));
        expect(focus[focus.length - 1]).toBe(CellHover.None);
        act(() => store.setHovered(5, 0));
        expect(focus.length).toBe(renders + 1);
        act(() => root.unmount());
    });
});
