import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { act } from '../../testing/react_act.js';
import { createRoot, type Root } from 'react-dom/client';

import { JsonView } from './json_view.js';

/// A script can't move the pointer: the elements under it get an attribute, and copies of the styles for `:hover` match it
function hover(element: Element): () => void {
    const style = document.createElement('style');
    style.textContent = [...document.styleSheets].flatMap(sheet => [...sheet.cssRules]).map(rule => rule.cssText)
        .filter(rule => rule.includes(':hover')).join('\n').replaceAll(':hover', '[data-hovered]');
    document.head.appendChild(style);
    const hovered: Element[] = [];
    for (let e: Element | null = element; e != null; e = e.parentElement) hovered.push(e);
    hovered.forEach(e => e.setAttribute('data-hovered', ''));
    return () => {
        style.remove();
        hovered.forEach(e => e.removeAttribute('data-hovered'));
    };
}

describe('JsonView array pagination', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('renders large arrays incrementally', () => {
        const value = Array.from({ length: 250 }, (_, index) => index);
        act(() => root.render(<JsonView value={value} arrayPageSize={100} />));

        const loadMore = () => container.querySelector<HTMLButtonElement>('[data-testid="json-array-load-more"]');
        expect(loadMore()).not.toBeNull();
        expect(container.textContent).not.toContain('249');

        act(() => loadMore()!.click());
        expect(container.textContent).toContain('199');
        expect(container.textContent).not.toContain('249');
    });

    it('paginates nested arrays until all items are shown', () => {
        const value = { embedding: Array.from({ length: 250 }, (_, index) => index) };
        act(() => root.render(<JsonView value={value} arrayPageSize={100} />));

        const loadMore = () => container.querySelector<HTMLButtonElement>('[data-testid="json-array-load-more"]');
        expect(loadMore()).not.toBeNull();
        expect(container.textContent).not.toContain('249');

        act(() => loadMore()!.click());
        act(() => loadMore()!.click());
        expect(container.textContent).toContain('249');
        expect(loadMore()).toBeNull();
    });

    it('opts out of enclosing Electron drag regions', () => {
        act(() => root.render(<JsonView value={{ nested: true }} />));

        expect(container.firstElementChild?.getAttribute('data-electron-drag-region')).toBe('false');
    });

    it('collapses nested values below a numeric depth', () => {
        const value = { a: { b: { c: { d: 'deep' } } } };
        act(() => root.render(<JsonView value={value} collapsed={2} />));

        expect(container.textContent).toContain('c');
        expect(container.textContent).not.toContain('deep');
        const collapsedButtons = container.querySelectorAll('button[aria-expanded="false"]');
        expect(collapsedButtons.length).toBe(1);

        act(() => (collapsedButtons[0] as HTMLButtonElement).click());
        expect(container.textContent).toContain('deep');
    });

    it('collapses every value with collapsed set', () => {
        act(() => root.render(<JsonView value={{ a: { b: 1 } }} collapsed />));
        expect(container.textContent).not.toContain('a');
        expect(container.textContent).toContain('1 item');

        act(() => container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click());
        expect(container.textContent).toContain('a');
        expect(container.textContent).not.toContain('b');
    });

    it('shows the copy button of hovered values only', () => {
        act(() => root.render(<JsonView value={{ a: 1, nested: { b: 2 } }} />));
        const shown = () => [...container.querySelectorAll<HTMLElement>('[data-testid="json-copy-value"]')]
            .map(button => getComputedStyle(button).display !== 'none');
        const [lineA, lineB] = container.querySelectorAll('[data-testid="json-entry-line"]');
        // The buttons of the root, of `a`, of `nested` and of `b`
        expect(shown()).toEqual([false, false, false, false]);

        const leave = hover(lineA);
        expect(shown()).toEqual([true, true, false, false]);
        leave();
        expect(shown()).toEqual([false, false, false, false]);

        // The pointer is on the values around a nested one as well
        const leaveNested = hover(lineB);
        expect(shown()).toEqual([true, false, true, true]);
        leaveNested();
    });

    it('copies strings without quotes', () => {
        const copied: string[] = [];
        const beforeCopy = (text: string) => {
            copied.push(text);
            return text;
        };
        act(() => root.render(<JsonView value={{ s: 'a "b"', n: 1 }} beforeCopy={beforeCopy} />));

        const [lineS, lineN] = Array.from(container.querySelectorAll('[data-testid="json-entry-line"]'));
        for (const line of [lineS, lineN]) {
            act(() => line.querySelector<HTMLButtonElement>('[data-testid="json-copy-value"]')!.click());
        }
        expect(copied).toEqual(['a "b"', '1']);
    });
});

describe('JsonView explorer variant', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('renders values without the JSON syntax', () => {
        const value = { message: 'hello', tags: ['a', 'b'], context: null, empty: '' };
        act(() => root.render(<JsonView value={value} variant="explorer" />));

        const text = container.textContent ?? '';
        expect(text).toContain('message');
        expect(text).toContain('hello');
        expect(text).toContain('2 items');
        expect(text).toContain('null');
        expect(text).toContain('empty');
        for (const symbol of ['{', '}', '[', ']', '"', ':']) {
            expect(text).not.toContain(symbol);
        }
    });

    it('toggles nested values when clicking their row', () => {
        const value = { nested: { inner: 'deep' } };
        act(() => root.render(<JsonView value={value} variant="explorer" collapsed={0} />));
        expect(container.textContent).not.toContain('deep');

        const button = container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
        act(() => (button.parentElement as HTMLElement).click());
        expect(container.textContent).toContain('deep');

        act(() => button.click());
        expect(container.textContent).not.toContain('deep');
    });
});
