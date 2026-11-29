import * as React from 'react';
import { act } from '../testing/react_act.js';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useOwnedEffect, useOwnedResource, useOwnedValue } from './owned.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

/// A task, the cleanup of an owned effect waits for one
const nextTask = () => new Promise(resolve => setTimeout(resolve, 0));

describe('useOwnedEffect', () => {
    let container: HTMLDivElement;
    let root: Root;
    let log: string[];

    // An Activity that hides and shows the owner runs its cleanups and its effects once more like StrictMode, which
    // does nothing in the production build of the tests
    function Owner(props: { children?: React.ReactNode }) {
        useOwnedEffect(() => {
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
        render('visible');
        await nextTask();
        expect(log).toEqual(['setup', 'child effect', 'child cleanup', 'child effect']);
    });

    it('cleans up in a task after an unmount', async () => {
        render('visible');
        act(() => root.unmount());
        expect(log).toEqual(['setup', 'child effect', 'child cleanup']);
        await nextTask();
        expect(log).toEqual(['setup', 'child effect', 'child cleanup', 'cleanup']);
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

describe('useOwnedResource', () => {
    let container: HTMLDivElement;
    let root: Root;
    let log: string[];
    let renders: (string | null)[];
    let count: number;

    function Owner(props: { name: string }) {
        const resource = useOwnedResource(() => {
            const value = `${props.name}${++count}`;
            log.push(`create ${value}`);
            return value;
        }, value => { log.push(`release ${value}`); }, [props.name]);
        renders.push(resource);
        return null;
    }
    const render = (name: string, mode: 'visible' | 'hidden' = 'visible') => act(() => root.render(
        <React.Activity mode={mode}><Owner name={name} /></React.Activity>,
    ));

    beforeEach(() => {
        log = [];
        renders = [];
        count = 0;
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('creates the value after the first render and keeps it while the deps stay', async () => {
        render('a');
        render('a');
        await nextTask();
        expect(renders).toEqual([null, 'a1', 'a1']);
        expect(log).toEqual(['create a1']);
    });

    it('keeps the value when the effects run again at once', async () => {
        render('a');
        render('a', 'hidden');
        render('a');
        await nextTask();
        expect(log).toEqual(['create a1']);
    });

    it('releases the value after the deps changed and after an unmount', async () => {
        render('a');
        render('b');
        expect(renders).toEqual([null, 'a1', null, 'b2']);
        await nextTask();
        expect(log).toEqual(['create a1', 'create b2', 'release a1']);
        act(() => root.unmount());
        await nextTask();
        expect(log).toEqual(['create a1', 'create b2', 'release a1', 'release b2']);
        root = createRoot(container);
    });

    it('creates anew when it is shown after the release ran', async () => {
        render('a');
        render('a', 'hidden');
        await nextTask();
        const shown = renders.length;
        render('a');
        expect(log).toEqual(['create a1', 'release a1', 'create a2']);
        // No render hands out the released value
        expect(renders.slice(shown)).toEqual([null, 'a2']);
    });
});
