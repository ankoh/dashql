import * as React from 'react';
import { act } from '../testing/react_act.js';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useOwnedEffect, useOwnedValue, type OwnedEffect } from './owned.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

/// A task, the cleanup of an owned effect waits for one
const nextTask = () => new Promise(resolve => setTimeout(resolve, 0));

describe('useOwnedEffect', () => {
    let container: HTMLDivElement;
    let root: Root;
    let log: string[];
    let owned: OwnedEffect;

    // An Activity that hides and shows the owner runs its cleanups and its effects once more like StrictMode, which
    // does nothing in the production build of the tests
    function Owner(props: { children?: React.ReactNode }) {
        owned = useOwnedEffect(() => {
            log.push('setup');
            return () => { log.push('cleanup'); };
        });
        return props.children;
    }
    function Child() {
        React.useEffect(() => {
            log.push('child effect');
            return () => { log.push('child cleanup'); };
        }, []);
        return null;
    }
    const render = (mode: 'visible' | 'hidden') => act(() => root.render(
        <React.Activity mode={mode}>
            <Owner><Child /></Owner>
        </React.Activity>,
    ));

    beforeEach(() => {
        log = [];
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('keeps its first run when the effects run again at once', async () => {
        render('visible');
        render('hidden');
        expect(owned.pendingCleanup()).not.toBeNull();
        render('visible');
        expect(owned.pendingCleanup()).toBeNull();
        await nextTask();
        expect(log).toEqual(['setup', 'child effect', 'child cleanup', 'child effect']);
    });

    it('cleans up in a task after an unmount', async () => {
        render('visible');
        act(() => root.unmount());
        expect(log).toEqual(['setup', 'child effect', 'child cleanup']);
        const pending = owned.pendingCleanup();
        expect(pending).not.toBeNull();
        await pending;
        expect(log).toEqual(['setup', 'child effect', 'child cleanup', 'cleanup']);
        expect(owned.pendingCleanup()).toBeNull();
        root = createRoot(container);
    });

    it('sets up anew before the effects of its children when it is shown after its cleanup ran', async () => {
        render('visible');
        render('hidden');
        await nextTask();
        render('visible');
        expect(log).toEqual(['setup', 'child effect', 'child cleanup', 'cleanup', 'setup', 'child effect']);
    });
});

describe('useOwnedValue', () => {
    let container: HTMLDivElement;
    let root: Root;
    let released: string[];

    function Owner(props: { value: string }) {
        useOwnedValue(props.value, value => { released.push(value); });
        return null;
    }
    const render = (value: string, mode: 'visible' | 'hidden' = 'visible') => act(() => root.render(
        <React.Activity mode={mode}><Owner value={value} /></React.Activity>,
    ));

    beforeEach(() => {
        released = [];
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('keeps the value when the effects run again at once', async () => {
        render('a');
        render('a', 'hidden');
        render('a');
        await nextTask();
        expect(released).toEqual([]);
    });

    it('releases a value after it changed and after an unmount', async () => {
        render('a');
        render('b');
        expect(released).toEqual([]);
        await nextTask();
        expect(released).toEqual(['a']);
        act(() => root.unmount());
        await nextTask();
        expect(released).toEqual(['a', 'b']);
        root = createRoot(container);
    });
});
