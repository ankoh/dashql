import * as React from 'react';
import { act, waitForRender } from '../testing/react_act.js';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Deferred } from './deferred.js';
import { Skeleton } from './skeleton.js';
import { RENDER_QUEUE } from '../dom/calm_frames.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

describe('Deferred', () => {
    let container: HTMLDivElement;
    let root: Root;
    /// Lets the queue run, a test holds it until it says so
    let release: () => void;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        RENDER_QUEUE.hold(new Promise<void>(resolve => { release = resolve; }));
    });

    afterEach(() => {
        release();
        act(() => root.unmount());
        container.remove();
    });

    const render = (content: React.ReactNode) => act(() => root.render(<Deferred fallback={<Skeleton />}>{content}</Deferred>));
    const skeleton = () => container.querySelector('[data-testid="skeleton"]');

    it('shows the fallback until a calm frame and the content from then on', async () => {
        render(<span data-testid="content">first</span>);
        expect(skeleton()).not.toBeNull();
        expect(container.querySelector('[data-testid="content"]')).toBeNull();

        release();
        await waitForRender(() => expect(skeleton()).toBeNull());
        expect(container.textContent).toBe('first');
        // New content renders right away, it waits only once
        render(<span data-testid="content">second</span>);
        expect(skeleton()).toBeNull();
        expect(container.textContent).toBe('second');
    });

    it('drops its task when it unmounts before a calm frame', () => {
        const drop = vi.fn();
        const schedule = vi.spyOn(RENDER_QUEUE, 'schedule').mockReturnValue(drop);
        try {
            render(<span>content</span>);
            expect(schedule).toHaveBeenCalledOnce();
            expect(drop).not.toHaveBeenCalled();
            act(() => root.render(<></>));
            expect(drop).toHaveBeenCalledOnce();
        } finally {
            schedule.mockRestore();
        }
    });

    it('shows the fallback over its mounted content while suspended and the content again in a calm frame', async () => {
        const mounts = vi.fn();
        function Content() {
            React.useEffect(() => mounts(), []);
            return <span data-testid="content">chart</span>;
        }
        release();
        render(<Content />);
        await waitForRender(() => expect(skeleton()).toBeNull());
        expect(mounts).toHaveBeenCalledOnce();

        const schedule = vi.spyOn(RENDER_QUEUE, 'schedule');
        let resume: () => void = () => {};
        act(() => { resume = RENDER_QUEUE.suspend(); });
        expect(skeleton()).not.toBeNull();
        // The content stays mounted below the fallback, a suspension doesn't schedule it again
        expect(container.querySelector('[data-testid="content"]')).not.toBeNull();
        expect(schedule).not.toHaveBeenCalled();

        act(() => resume());
        expect(skeleton()).not.toBeNull();
        expect(schedule).toHaveBeenCalledOnce();
        schedule.mockRestore();
        await waitForRender(() => expect(skeleton()).toBeNull());
        expect(container.textContent).toBe('chart');
        expect(mounts).toHaveBeenCalledOnce();
    });

    it('renders immediate content right away and shows the fallback only while suspended', async () => {
        act(() => root.render(<Deferred immediate fallback={<Skeleton />}><span>chart</span></Deferred>));
        expect(skeleton()).toBeNull();
        expect(container.textContent).toBe('chart');

        let resume: () => void = () => {};
        act(() => { resume = RENDER_QUEUE.suspend(); });
        expect(skeleton()).not.toBeNull();
        release();
        act(() => resume());
        await waitForRender(() => expect(skeleton()).toBeNull());
    });
});
