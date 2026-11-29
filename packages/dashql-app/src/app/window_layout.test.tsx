import * as React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';

import { IPhoneStandIns, windowLayoutOfSettings } from './window_layout.js';

describe('windowLayoutOfSettings', () => {
    it('reads the window layout, and the former switch of the macOS layout as macOS', () => {
        expect(windowLayoutOfSettings(undefined)).toBeNull();
        expect(windowLayoutOfSettings({})).toBeNull();
        expect(windowLayoutOfSettings({ macWindowLayout: true })).toBe('mac');
        expect(windowLayoutOfSettings({ macWindowLayout: false })).toBeNull();
        expect(windowLayoutOfSettings({ windowLayout: 'iphone' })).toBe('iphone');
        expect(windowLayoutOfSettings({ windowLayout: 'iphone', macWindowLayout: true })).toBe('iphone');
    });
});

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
        expect(document.documentElement.dataset.windowLayout).toBe('iphone');
        expect(safeArea('top')).toBe('59px');
        expect(safeArea('bottom')).toBe('34px');
        expect(root.container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(2);
        root.unmount();
        root = null;
        expect(document.documentElement.dataset.windowLayout).toBeUndefined();
        expect(safeArea('top')).not.toBe('59px');
    });
});
