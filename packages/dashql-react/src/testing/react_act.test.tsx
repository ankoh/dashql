import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, waitForRender } from './react_act.js';

describe('act of the tests', () => {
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

    it('renders a click and the update of its callback when it returns', () => {
        function Counter(): React.ReactElement {
            const [count, setCount] = React.useState(0);
            return <button onClick={() => setCount(c => c + 1)}>{count}</button>;
        }
        act(() => root.render(<Counter />));
        const button = container.querySelector('button')!;
        act(() => { button.click(); });
        expect(button.textContent).toBe('1');
    });

    it('waits for an update after an await and the updates of the effects that it causes', async () => {
        let setValue!: (value: number) => void;
        function Doubled(): React.ReactElement {
            const [value, set] = React.useState(0);
            const [doubled, setDoubled] = React.useState(0);
            const [quadrupled, setQuadrupled] = React.useState(0);
            setValue = set;
            React.useEffect(() => setDoubled(value * 2), [value]);
            React.useEffect(() => setQuadrupled(doubled * 2), [doubled]);
            return <span>{`${value} ${doubled} ${quadrupled}`}</span>;
        }
        act(() => root.render(<Doubled />));
        await act(async () => {
            await Promise.resolve();
            // Outside of an event and of flushSync, the update gets the default lane
            setValue(2);
        });
        await waitForRender(() => expect(container.textContent).toBe('2 4 8'));
    });

    it('waits for a transition', async () => {
        let setValue!: (value: number) => void;
        function Value(): React.ReactElement {
            const [value, set] = React.useState(0);
            setValue = set;
            return <span>{value}</span>;
        }
        act(() => root.render(<Value />));
        act(() => React.startTransition(() => setValue(3)));
        await waitForRender(() => expect(container.textContent).toBe('3'));
    });

    it('waits for a rendered state under fake timers', async () => {
        vi.useFakeTimers();
        try {
            let resolve!: (value: string) => void;
            const text = new Promise<string>(r => { resolve = r; });
            function Text(): React.ReactElement {
                const [value, setValue] = React.useState('loading');
                React.useEffect(() => { void text.then(setValue); }, []);
                return <span>{value}</span>;
            }
            act(() => root.render(<Text />));
            resolve('loaded');
            await waitForRender(() => expect(container.textContent).toBe('loaded'));
        } finally {
            vi.useRealTimers();
        }
    });
});
