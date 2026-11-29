import * as React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';

import { IPhoneStandIns, deviceOfSettings } from './window_layout.js';

describe('deviceOfSettings', () => {
    it('reads the device, the former window layouts and the former switch of the macOS layout', () => {
        expect(deviceOfSettings(undefined)).toBeNull();
        expect(deviceOfSettings({})).toBeNull();
        expect(deviceOfSettings({ device: 'desktop' })).toBe('desktop');
        expect(deviceOfSettings({ device: 'desktop', windowLayout: 'iphone' })).toBe('desktop');
        expect(deviceOfSettings({ macWindowLayout: true })).toBe('mac');
        expect(deviceOfSettings({ macWindowLayout: false })).toBeNull();
        expect(deviceOfSettings({ windowLayout: 'mac' })).toBe('mac');
        expect(deviceOfSettings({ windowLayout: 'iphone' })).toBe('phone');
        expect(deviceOfSettings({ windowLayout: 'iphone', macWindowLayout: true })).toBe('phone');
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
