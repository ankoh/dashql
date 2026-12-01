import { describe, expect, it } from 'vitest';

import { revealShift } from './reveal.js';

describe('revealShift', () => {
    it('keeps a span that is in the space', () => {
        expect(revealShift(100, 100, 16, 420)).toBe(0);
    });

    it('moves a span before the space to the start of the space', () => {
        expect(revealShift(-100, 100, 16, 420)).toBe(116);
    });

    it('moves a span after the space to the end of the space', () => {
        expect(revealShift(600, 100, 16, 420)).toBe(420 - 700);
    });

    it('shows the start of a span larger than the space', () => {
        expect(revealShift(600, 1000, 16, 420)).toBe(16 - 600);
        expect(revealShift(16, 1000, 16, 420)).toBe(0);
    });
});
