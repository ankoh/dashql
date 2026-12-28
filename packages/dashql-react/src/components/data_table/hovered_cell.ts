import * as React from 'react';

/// How a single cell is hovered
export enum CellHover {
    None = 0,
    /// Another cell in the same row is hovered
    Secondary = 1,
    /// The cell itself is hovered
    Primary = 2,
}

/// The hovered cell of a data table, kept outside of React state.
/// Cells subscribe by their data row so that moving the pointer only re-renders the previous and the next row.
export class HoveredCellStore {
    protected hoveredRow: number | null = null;
    protected hoveredField: number | null = null;
    protected listenersByRow = new Map<number, Set<() => void>>();

    public setHovered(row: number | null, field: number | null) {
        if (row === this.hoveredRow && field === this.hoveredField) {
            return;
        }
        const prevRow = this.hoveredRow;
        this.hoveredRow = row;
        this.hoveredField = field;
        if (prevRow != null) {
            this.notify(prevRow);
        }
        if (row != null && row !== prevRow) {
            this.notify(row);
        }
    }

    public hoverOf(row: number, field: number): CellHover {
        if (row !== this.hoveredRow) {
            return CellHover.None;
        }
        return field === this.hoveredField ? CellHover.Primary : CellHover.Secondary;
    }

    public subscribe(row: number, listener: () => void): () => void {
        let listeners = this.listenersByRow.get(row);
        if (listeners == null) {
            listeners = new Set();
            this.listenersByRow.set(row, listeners);
        }
        listeners.add(listener);
        return () => {
            const current = this.listenersByRow.get(row);
            if (current == null) return;
            current.delete(listener);
            if (current.size == 0) {
                this.listenersByRow.delete(row);
            }
        };
    }

    protected notify(row: number) {
        const listeners = this.listenersByRow.get(row);
        if (listeners == null) return;
        for (const listener of [...listeners]) {
            listener();
        }
    }
}

/// Subscribe to the hover of a single cell
export function useCellHover(store: HoveredCellStore, row: number, field: number): CellHover {
    const subscribe = React.useCallback((listener: () => void) => store.subscribe(row, listener), [store, row]);
    const getSnapshot = React.useCallback(() => store.hoverOf(row, field), [store, row, field]);
    return React.useSyncExternalStore(subscribe, getSnapshot);
}
