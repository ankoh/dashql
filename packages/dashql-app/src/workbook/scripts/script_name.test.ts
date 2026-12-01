import { describe, it, expect } from 'vitest';

import { randomScriptName } from './script_name.js';

describe('randomScriptName', () => {
    it('produces an underscore-joined two-word lowercase name', () => {
        expect(randomScriptName()).toMatch(/^[a-z]+_[a-z]+$/);
    });

    it('is deterministic for a given rng', () => {
        // A constant rng selects the first word from each list.
        expect(randomScriptName(() => 0)).toBe('amber_badger');
        expect(randomScriptName(() => 0)).toBe(randomScriptName(() => 0));
    });
});
