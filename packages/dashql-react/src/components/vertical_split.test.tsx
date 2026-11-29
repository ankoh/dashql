import * as React from 'react';
import { act } from '../testing/react_act.js';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ResizeObserverMock } from '../testing/resize_observer_mock.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
vi.stubGlobal('ResizeObserver', ResizeObserverMock);

import { VerticalSplit } from './vertical_split.js';

function dispatchPointerEvent(target: EventTarget, type: string, init: PointerEventInit) {
    const event = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
    Object.defineProperties(event, {
        button: { value: init.button ?? 0 },
        clientY: { value: init.clientY ?? 0 },
        pointerId: { value: init.pointerId ?? 1 },
    });
    target.dispatchEvent(event);
}

describe('VerticalSplit', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        ResizeObserverMock.reset();
        container = document.createElement('div');
        container.style.height = '516px';
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    function renderSplit() {
        act(() => root.render(
            <VerticalSplit
                first={<div>Editor</div>}
                second={<div>Result</div>}
                defaultRatio={0.4}
                minFirstSize={120}
                minSecondSize={160}
                separatorLabel="Resize editor and result"
            />,
        ));
        const separator = container.querySelector<HTMLElement>('[role="separator"]')!;
        const split = separator.parentElement!;
        split.getBoundingClientRect = () => ({
            x: 0,
            y: 100,
            top: 100,
            left: 0,
            right: 600,
            bottom: 616,
            width: 600,
            height: 516,
            toJSON: () => ({}),
        });
        act(() => ResizeObserverMock.triggerAll());
        return { separator, split };
    }

    it('exposes an adjustable separator with the initial ratio', () => {
        const { separator } = renderSplit();

        expect(separator.getAttribute('aria-label')).toBe('Resize editor and result');
        expect(separator.getAttribute('aria-orientation')).toBe('horizontal');
        expect(separator.getAttribute('aria-valuenow')).toBe('40');
        expect(container.textContent).toContain('Editor');
        expect(container.textContent).toContain('Result');
    });

    it('resizes and clamps both panes while dragging', () => {
        const { separator } = renderSplit();

        act(() => {
            dispatchPointerEvent(separator, 'pointerdown', { pointerId: 4, clientY: 308 });
            dispatchPointerEvent(window, 'pointermove', { pointerId: 4, clientY: 508 });
        });
        const dragged = separator.getAttribute('aria-valuenow');
        expect(Number(dragged)).toBeGreaterThan(40);

        act(() => dispatchPointerEvent(window, 'pointerup', { pointerId: 4, clientY: 508 }));
        // Dragging to the bottom stops where the result pane keeps its minimum
        act(() => separator.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })));
        expect(separator.getAttribute('aria-valuenow')).toBe(dragged);
    });

    it('supports keyboard resizing', () => {
        const { separator } = renderSplit();

        const value = () => Number(separator.getAttribute('aria-valuenow'));
        act(() => separator.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
        const down = value();
        expect(down).toBeGreaterThan(40);

        act(() => separator.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })));
        expect(value()).toBeLessThan(40);

        act(() => separator.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })));
        expect(value()).toBeGreaterThan(down);
    });

    it('restores the previous size after pointer cancellation', () => {
        const { separator } = renderSplit();

        act(() => {
            dispatchPointerEvent(separator, 'pointerdown', { pointerId: 7, clientY: 308 });
            dispatchPointerEvent(window, 'pointermove', { pointerId: 7, clientY: 508 });
            dispatchPointerEvent(window, 'pointercancel', { pointerId: 7, clientY: 508 });
        });

        expect(separator.getAttribute('aria-valuenow')).toBe('40');
    });

    it('swaps panel sizes on a click or tap without dragging', () => {
        const { separator } = renderSplit();

        act(() => {
            dispatchPointerEvent(separator, 'pointerdown', { pointerId: 9, clientY: 308 });
            dispatchPointerEvent(window, 'pointerup', { pointerId: 9, clientY: 308 });
        });

        expect(separator.getAttribute('aria-valuenow')).toBe('60');
    });

    it('shows one pane alone without remounting either', () => {
        const show = (single: 'first' | 'second' | null) => act(() => root.render(
            <VerticalSplit single={single} first={<input data-testid="first" />} second={<div data-testid="second" />} />,
        ));
        const part = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
        const shown = (testId: string) => getComputedStyle(part(testId).parentElement!).display !== 'none';
        show(null);
        const first = part('first');
        const second = part('second');
        expect(container.querySelector('[role="separator"]')).not.toBeNull();

        show('first');
        expect(container.querySelector('[role="separator"]')).toBeNull();
        expect([shown('first'), shown('second')]).toEqual([true, false]);
        show('second');
        expect([shown('first'), shown('second')]).toEqual([false, true]);
        show(null);
        expect([shown('first'), shown('second')]).toEqual([true, true]);
        expect(part('first')).toBe(first);
        expect(part('second')).toBe(second);
    });
});
