import * as React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';

import { IPhoneStandIns } from './window_layout.js';

describe('IPhoneStandIns', () => {
    let root: ReturnType<typeof createTestRoot> | null = null;
    afterEach(() => {
        root?.unmount();
        root = null;
    });

    it('gives the window the safe areas of an iPhone while it shows', async () => {
        const safeArea = (edge: string) => getComputedStyle(document.documentElement).getPropertyValue(`--safe_area_${edge}`).trim();
        root = createTestRoot();
        await root.render(<IPhoneStandIns />);
        expect(document.documentElement.dataset.device).toBe('phone');
        expect(safeArea('top')).toBe('59px');
        expect(safeArea('bottom')).toBe('34px');
        expect(root.container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(2);
        root.unmount();
        root = null;
        expect(document.documentElement.dataset.device).toBeUndefined();
        expect(safeArea('top')).not.toBe('59px');
    });
});
