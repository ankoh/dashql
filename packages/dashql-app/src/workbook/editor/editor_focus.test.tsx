import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useOnceEdited } from './editor_focus.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

function Mark(props: { marked: boolean }) {
    return <span data-testid="mark">{useOnceEdited(props.marked) ? 'shown' : 'hidden'}</span>;
}

describe('a mark that an edit of a script sets', () => {
    let container: HTMLDivElement;
    let root: Root;
    beforeEach(() => {
        vi.useFakeTimers();
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });
    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        vi.useRealTimers();
    });
    const render = (marked: boolean) => act(() => root.render(
        <>
            <div data-script-editor=""><input data-testid="a" /></div>
            <div data-script-editor=""><input data-testid="b" /></div>
            <button data-testid="button" />
            <Mark marked={marked} />
        </>
    ));
    const focus = (testId: string) => act(() => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!.focus());
    const pause = () => act(() => { vi.advanceTimersByTime(1000); });
    const mark = () => container.querySelector('[data-testid="mark"]')!.textContent;

    it('shows at once without an edit', () => {
        render(false);
        expect(mark()).toBe('hidden');
        render(true);
        expect(mark()).toBe('shown');
    });

    it('waits until the focus left the script editors', () => {
        render(false);
        focus('a');
        render(true);
        pause();
        expect(mark()).toBe('hidden');
        // Another script editor goes on with the edit
        focus('b');
        pause();
        expect(mark()).toBe('hidden');
        // The click that takes the focus lands before the mark changes the layout
        focus('button');
        expect(mark()).toBe('hidden');
        pause();
        expect(mark()).toBe('shown');
    });

    it('stays when an edit starts and goes as soon as it is gone', () => {
        render(true);
        focus('a');
        pause();
        expect(mark()).toBe('shown');
        render(false);
        expect(mark()).toBe('hidden');
        render(true);
        expect(mark()).toBe('hidden');
    });
});
