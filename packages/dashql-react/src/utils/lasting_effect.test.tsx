import * as React from 'react';
import { act } from '../testing/react_act.js';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useLastingEffect, type LastingEffect } from './lasting_effect.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

/// A task, the cleanup of a lasting effect waits for one
const nextTask = () => new Promise(resolve => setTimeout(resolve, 0));

describe('useLastingEffect', () => {
    let container: HTMLDivElement;
    let root: Root;
    let log: string[];
    let lasting: LastingEffect;

    // An Activity that hides and shows the owner runs its cleanups and its effects once more like StrictMode, which
    // does nothing in the production build of the tests
    function Owner(props: { children?: React.ReactNode }) {
        lasting = useLastingEffect(() => {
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
        expect(lasting.pendingCleanup()).not.toBeNull();
        render('visible');
        expect(lasting.pendingCleanup()).toBeNull();
        await nextTask();
        expect(log).toEqual(['setup', 'child effect', 'child cleanup', 'child effect']);
    });

    it('cleans up in a task after an unmount', async () => {
        render('visible');
        act(() => root.unmount());
        expect(log).toEqual(['setup', 'child effect', 'child cleanup']);
        const pending = lasting.pendingCleanup();
        expect(pending).not.toBeNull();
        await pending;
        expect(log).toEqual(['setup', 'child effect', 'child cleanup', 'cleanup']);
        expect(lasting.pendingCleanup()).toBeNull();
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
