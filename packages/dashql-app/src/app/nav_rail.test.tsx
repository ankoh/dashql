import * as React from 'react';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { MemoryRouter } from 'react-router-dom';

import { isWorkspacePath, NavRailPages } from './nav_rail.js';
import { WorkbookViewModeProvider } from '../workbook/workbook_view_mode.js';
import { FakeRuntime } from '@akohn/dashql-react/testing/fake_runtime';

describe('Nav rail', () => {
    it('marks the workbook pages as the workspace', () => {
        expect(isWorkspacePath('/')).toBe(true);
        expect(isWorkspacePath('/workbooks/abc')).toBe(true);
        expect(isWorkspacePath('/workbooks')).toBe(true);
    });

    it('leaves other pages outside the workspace', () => {
        expect(isWorkspacePath('/oauth')).toBe(false);
        expect(isWorkspacePath('/workbooksx')).toBe(false);
    });
});

describe('Nav rail pages', () => {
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

    // A workbook is open, so the rail shows the shell
    const render = () => act(() => root.render(
        <FakeRuntime><MemoryRouter initialEntries={['/workbooks/abc']}>
            <WorkbookViewModeProvider>
                <NavRailPages wide={true} />
            </WorkbookViewModeProvider>
        </MemoryRouter></FakeRuntime>,
    ));
    const labels = () => [...container.querySelectorAll('button')].map(button => button.getAttribute('aria-label'));

    it('shows the workspace, the shell, the agent and the connections', () => {
        render();
        expect(labels()).toEqual(['Workspace', 'Shell', 'Agent', 'Connections']);
        expect(container.querySelector('button[aria-label="Workspace"]')!.getAttribute('aria-current')).toBe('page');
    });

    it('opens the agent and goes back to the workbook', async () => {
        render();
        const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
        act(() => button('Agent').click());
        await waitForRender(() => expect(button('Agent').getAttribute('aria-current')).toBe('page'));
        expect(button('Workspace').getAttribute('aria-current')).toBeNull();
        // The rail still knows the workbook
        expect(button('Shell')).not.toBeNull();
        act(() => button('Workspace').click());
        await waitForRender(() => expect(button('Workspace').getAttribute('aria-current')).toBe('page'));
        expect(button('Agent').getAttribute('aria-current')).toBeNull();
    });

    it('opens the connections and goes back to the workbook', async () => {
        render();
        const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
        act(() => button('Connections').click());
        await waitForRender(() => expect(button('Connections').getAttribute('aria-current')).toBe('page'));
        expect(button('Workspace').getAttribute('aria-current')).toBeNull();
    });
});
