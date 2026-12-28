import * as React from 'react';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    WorkbookViewMode,
    WorkbookViewModeProvider,
    defaultViewOfViewMode,
    isDefaultViewMode,
    useWorkbookViewMode,
    viewModeOfDefaultView,
    workbookViewModeFromSearch,
    showsWorkbookView,
    workbookViewModeOfLocation,
    workbookViewNavigation,
    workbookViewSearch,
    type WorkbookViewModeContextValue,
} from './workbook_view_mode.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

describe('default views', () => {
    it('names the views that a workbook opens in, the feed is no name', () => {
        expect(defaultViewOfViewMode(WorkbookViewMode.Feed)).toBeNull();
        expect(defaultViewOfViewMode(WorkbookViewMode.Dashboard)).toBe('dashboard');
        expect(defaultViewOfViewMode(WorkbookViewMode.Dataflow)).toBe('dataflow');
        for (const name of ['dashboard', 'dataflow']) expect(defaultViewOfViewMode(viewModeOfDefaultView(name))).toBe(name);
        // A workbook opens in neither the console nor the shell
        expect(isDefaultViewMode(WorkbookViewMode.Feed)).toBe(true);
        expect(isDefaultViewMode(WorkbookViewMode.Console)).toBe(false);
        expect(isDefaultViewMode(WorkbookViewMode.Shell)).toBe(false);
        expect(defaultViewOfViewMode(WorkbookViewMode.Console)).toBeNull();
    });

    it('opens the feed for a name that the app does not know', () => {
        for (const name of [null, undefined, '', 'feed', 'console', 'board']) {
            expect(viewModeOfDefaultView(name)).toBe(WorkbookViewMode.Feed);
        }
    });
});

describe('workbook view URL state', () => {
    it('reads the view from the view query parameter', () => {
        expect(workbookViewModeFromSearch('?view=dashboard')).toBe(WorkbookViewMode.Dashboard);
        expect(workbookViewModeFromSearch('?view=dataflow')).toBe(WorkbookViewMode.Dataflow);
        expect(workbookViewModeFromSearch('?view=console')).toBe(WorkbookViewMode.Console);
        expect(workbookViewModeFromSearch('?view=workbook')).toBe(WorkbookViewMode.Feed);
        expect(workbookViewModeFromSearch('')).toBe(WorkbookViewMode.Feed);
    });

    it('replaces only the view parameter and preserves other query state', () => {
        expect(workbookViewSearch('?foo=bar', WorkbookViewMode.Dashboard)).toBe('?foo=bar&view=dashboard');
        expect(workbookViewSearch('?foo=bar&view=dashboard', WorkbookViewMode.Shell)).toBe('?foo=bar');
        expect(workbookViewSearch('?view=dashboard', WorkbookViewMode.Dataflow)).toBe('?view=dataflow');
    });

    it('preserves router state when replacing the view query parameter', () => {
        const state = { workbookId: 'workbook', openingWorkbook: false };
        expect(workbookViewNavigation({
            pathname: '/workbooks/workbook',
            search: '?foo=bar',
            hash: '#result',
            state,
        }, 'workbook', WorkbookViewMode.Dashboard)).toEqual({
            to: {
                pathname: '/workbooks/workbook',
                search: '?foo=bar&view=dashboard',
                hash: '#result',
            },
            options: { replace: true, state },
        });
    });
});

describe('the page of the connections', () => {
    const state = { workbookId: 'a', openingWorkbook: false };
    it('leaves the workbook as a step of the history', () => {
        const { to, options } = workbookViewNavigation({ pathname: '/workbooks/a', search: '?view=dashboard', hash: '', state }, 'a', WorkbookViewMode.Connections);
        expect(to).toEqual({ pathname: '/connections', search: '', hash: '' });
        expect(options).toEqual({ replace: false, state });
    });

    it('goes back to the workbook of the route without the relation', () => {
        const location = { pathname: '/connections/c', search: '?table=t', hash: '', state };
        const { to, options } = workbookViewNavigation(location, 'a', WorkbookViewMode.Shell);
        expect(to).toEqual({ pathname: '/workbooks/a/shell', search: '', hash: '' });
        expect(options).toEqual({ replace: false, state });
        expect(workbookViewModeOfLocation(location)).toBe(WorkbookViewMode.Connections);
        // Without a workbook the root opens the greeter
        expect(workbookViewNavigation(location, null, WorkbookViewMode.Feed).to.pathname).toBe('/');
    });
});

describe('the list of the workbooks', () => {
    const state = { workbookId: 'a', openingWorkbook: false };
    it('is a page above the workbook, a step of the history both ways', () => {
        const up = workbookViewNavigation({ pathname: '/workbooks/a/shell', search: '', hash: '', state }, 'a', WorkbookViewMode.Workbooks);
        expect(up).toEqual({ to: { pathname: '/workbooks', search: '', hash: '' }, options: { replace: false, state } });
        const list = { pathname: '/workbooks', search: '', hash: '', state };
        expect(workbookViewModeOfLocation(list)).toBe(WorkbookViewMode.Workbooks);
        expect(showsWorkbookView(WorkbookViewMode.Workbooks)).toBe(false);
        expect(workbookViewNavigation(list, 'a', WorkbookViewMode.Feed).to.pathname).toBe('/workbooks/a');
    });
});

describe('workbook view mode', () => {
    let container: HTMLDivElement;
    let root: Root;
    let view: WorkbookViewModeContextValue;
    let navigate: NavigateFunction;
    let search: string;
    let pathname: string;
    function Probe() {
        view = useWorkbookViewMode();
        navigate = useNavigate();
        ({ pathname, search } = useLocation());
        return null;
    }
    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        act(() => root.render(
            <MemoryRouter initialEntries={['/workbooks/a']}>
                <WorkbookViewModeProvider><Probe /></WorkbookViewModeProvider>
            </MemoryRouter>,
        ));
    });
    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    // The router navigates in a transition, a view of the URL shows once it rendered
    it('shows the mode of the URL', async () => {
        const shows = (mode: WorkbookViewMode, path: string) => waitForRender(() => expect([view.mode, pathname + search]).toEqual([mode, path]));
        await shows(WorkbookViewMode.Feed, '/workbooks/a');
        act(() => view.setMode(WorkbookViewMode.Dashboard));
        await shows(WorkbookViewMode.Dashboard, '/workbooks/a?view=dashboard');
        // The shell and the agent are part of the path and leave the view
        act(() => view.setMode(WorkbookViewMode.Shell));
        await shows(WorkbookViewMode.Shell, '/workbooks/a/shell');
        act(() => view.setMode(WorkbookViewMode.Agent));
        await shows(WorkbookViewMode.Agent, '/workbooks/a/agent');
        // The history goes back through them
        act(() => void navigate(-1));
        await shows(WorkbookViewMode.Shell, '/workbooks/a/shell');
        act(() => void navigate(-1));
        await shows(WorkbookViewMode.Dashboard, '/workbooks/a?view=dashboard');
        act(() => void navigate('/workbooks/a/agent'));
        await shows(WorkbookViewMode.Agent, '/workbooks/a/agent');
        act(() => view.setMode(WorkbookViewMode.Feed));
        await shows(WorkbookViewMode.Feed, '/workbooks/a');
    });

    it('shows another workbook in a mode in place of the navigation that selected it', async () => {
        act(() => view.setMode(WorkbookViewMode.Agent));
        await waitForRender(() => expect(pathname).toBe('/workbooks/a/agent'));
        act(() => {
            void navigate('/workbooks/b');
            view.setMode(WorkbookViewMode.Feed, 'b');
        });
        await waitForRender(() => expect(pathname).toBe('/workbooks/b'));
        act(() => void navigate(-1));
        await waitForRender(() => expect(pathname).toBe('/workbooks/a/agent'));
    });

    it('falls back to the workbook for an unknown view, also in the URL', async () => {
        act(() => void navigate('/workbooks/a?view=unknown&foo=bar'));
        await waitForRender(() => expect(search).toBe('?foo=bar'));
        expect(view.mode).toBe(WorkbookViewMode.Feed);
    });
});
