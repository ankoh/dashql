import { describe, expect, it } from 'vitest';

import { resolveDataSearchMatches } from './computation_types.js';
import { tableFromArrays } from '../testing/arrow_fixtures.js';

describe('the matches of a data search', () => {
    it('reads Arrow list values into matching column indexes', () => {
        const result = tableFromArrays({
            row_idx: new Int32Array([1, 3]),
            column_indices: [[0, 2], [1]],
        });
        expect(resolveDataSearchMatches(true, 1, { table: () => result })).toEqual(new Map([
            [1, [0, 2]],
            [3, [1]],
        ]));
    });
});
