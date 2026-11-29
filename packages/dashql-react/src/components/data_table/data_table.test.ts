import { describe, expect, it } from 'vitest';

import { COLUMN_HEADER_HEIGHT, computeGridHeight, fittingRowCount, ROW_HEIGHT, TOUCH_ROW_HEIGHT } from './data_table.js';

describe('computeGridHeight', () => {
    it('keeps a fitted grid at its base result height when cross-filtering rows', () => {
        const fitted = {
            baseRowCount: 8, headerHeight: 108, scrollbarHeight: 0, rowHeight: ROW_HEIGHT, fitHeight: true, maxHeight: 568,
        };
        const initialHeight = computeGridHeight({ ...fitted, visibleRowCount: 8 });
        const heightAfterCrossFiltering = computeGridHeight({ ...fitted, visibleRowCount: 1 });
        const heightAfterCrossFilteringToZero = computeGridHeight({ ...fitted, visibleRowCount: 0 });

        expect(initialHeight).toBe(108 + 8 * ROW_HEIGHT);
        expect(heightAfterCrossFiltering).toBe(initialHeight);
        expect(heightAfterCrossFilteringToZero).toBe(initialHeight);
    });

    it('caps large results at the configured maximum height', () => {
        expect(computeGridHeight({
            baseRowCount: 100, visibleRowCount: 100, headerHeight: 108, scrollbarHeight: 15, rowHeight: ROW_HEIGHT,
            fitHeight: true, maxHeight: 568,
        })).toBe(568);
    });

    it('fits the taller rows of a touch screen', () => {
        expect(computeGridHeight({
            baseRowCount: 8, visibleRowCount: 8, headerHeight: 108, scrollbarHeight: 0, rowHeight: TOUCH_ROW_HEIGHT,
            fitHeight: true, maxHeight: 568,
        })).toBe(108 + 8 * TOUCH_ROW_HEIGHT);
    });
});

describe('fittingRowCount', () => {
    it('counts the rows below the column header, the last one may be cut off', () => {
        expect(fittingRowCount(COLUMN_HEADER_HEIGHT + 5 * ROW_HEIGHT, ROW_HEIGHT)).toBe(5);
        expect(fittingRowCount(COLUMN_HEADER_HEIGHT + 5 * ROW_HEIGHT + 1, ROW_HEIGHT)).toBe(6);
        // A host that is a little taller than 7 rows shows a cut off eighth row and not 7 rows over a hole
        expect(fittingRowCount(COLUMN_HEADER_HEIGHT + 7 * ROW_HEIGHT + 12, ROW_HEIGHT)).toBe(8);
    });

    it('counts the taller rows of a touch screen', () => {
        expect(fittingRowCount(COLUMN_HEADER_HEIGHT + 5 * TOUCH_ROW_HEIGHT, TOUCH_ROW_HEIGHT)).toBe(5);
    });

    it('shows one row in a host that is too small', () => {
        expect(fittingRowCount(0, ROW_HEIGHT)).toBe(1);
    });
});
