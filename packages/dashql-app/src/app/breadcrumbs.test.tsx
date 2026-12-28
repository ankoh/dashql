import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { Breadcrumbs } from './breadcrumbs.js';

describe('Breadcrumbs', () => {
    let root: ReturnType<typeof createTestRoot>;
    beforeEach(() => { root = createTestRoot(); });
    afterEach(() => root.unmount());

    const LONG = 'Quarterly revenue by region and product line 2026';
    const render = (width: number, ancestors: string[], current: string, onClick = vi.fn<(label: string) => void>()) => {
        root.render(
            <div style={{ display: 'flex', width }}>
                <Breadcrumbs ancestors={ancestors.map(label => ({ label, onClick: () => onClick(label) }))} current={current} />
            </div>,
        );
        return onClick;
    };
    const links = () => [...root.container.querySelectorAll('button')];
    const current = () => root.container.querySelector<HTMLElement>('[aria-current="page"]')!;

    it('leads to the pages above', () => {
        const onClick = render(600, ['Connections', 'Lake'], 'orders');
        expect(links().map(link => link.textContent)).toEqual(['Connections', 'Lake']);
        expect(current().textContent).toBe('orders');
        act(() => links()[1].click());
        expect(onClick).toHaveBeenCalledWith('Lake');
    });

    it('turns a single page above into an arrow once the name needs the room', async () => {
        const onClick = render(600, ['Workbooks'], LONG);
        await waitForRender(() => expect(links()[0].textContent).toBe('Workbooks'));
        render(320, ['Workbooks'], LONG, onClick);
        await waitForRender(() => expect(links()[0].querySelector('svg')).not.toBeNull());
        expect(links()[0].getAttribute('aria-label')).toBe('Workbooks');
        act(() => links()[0].click());
        expect(onClick).toHaveBeenCalledWith('Workbooks');
        render(600, ['Workbooks'], LONG, onClick);
        await waitForRender(() => expect(links()[0].textContent).toBe('Workbooks'));
    });

    it('cuts the page right above first', () => {
        render(260, ['Connections', LONG], 'orders');
        const cut = (element: HTMLElement) => element.scrollWidth > element.clientWidth;
        expect(cut(links()[0])).toBe(false);
        expect(cut(links()[1])).toBe(true);
        expect(cut(current())).toBe(false);
    });
});
