import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { RuntimeContextProvider } from '@akohn/dashql-react/hooks';
import { fakeRuntime } from '@akohn/dashql-react/testing/fake_runtime';
import {
    KEEP_PAGE,
    OPEN_IMPORTED_WORKBOOK,
    OPEN_LINK_WORKBOOK,
    OPEN_WORKBOOK,
    type RouteContext,
    type RouteTarget,
    SELECT_WORKBOOK,
    SETTLE_IMPORTED_WORKBOOK,
    WORKBOOK_PATH,
    workbookAreaFromPathname,
    workbookIdFromPathname,
    workbookPath,
    connectionIdFromPathname,
    connectionsPath,
    isConnectionsPathname,
    isWorkbooksPathname,
    keepsWorkbook,
    relationFromSearch,
    relationSearch,
    useRouteContext,
    useRouterNavigate,
} from './router.js';

describe('workbook routes', () => {
    it('builds and reads the canonical workbook route', () => {
        expect(workbookPath('workbook id')).toBe('/workbooks/workbook%20id');
        expect(workbookIdFromPathname('/workbooks/workbook%20id')).toBe('workbook id');
    });

    it('reads the shell and the agent of a workbook from its path', () => {
        for (const area of ['shell', 'agent'] as const) {
            const path = workbookPath('workbook id', area);
            expect(path).toBe(`/workbooks/workbook%20id/${area}`);
            expect([workbookIdFromPathname(path), workbookAreaFromPathname(path)]).toEqual(['workbook id', area]);
        }
        expect(workbookAreaFromPathname('/workbooks/shell')).toBeNull();
        expect(workbookIdFromPathname('/workbooks/s0/other')).toBeNull();
    });

    it('ignores non-workbook and malformed routes', () => {
        expect(workbookIdFromPathname('/')).toBeNull();
        expect(workbookIdFromPathname('/workbooks/%E0%A4%A')).toBeNull();
    });
});

describe('connection routes', () => {
    it('builds and reads the paths of the connections', () => {
        expect(connectionsPath()).toBe('/connections');
        expect(connectionIdFromPathname('/connections')).toBeNull();
        expect(connectionIdFromPathname(connectionsPath('a b'))).toBe('a b');
        expect(connectionIdFromPathname('/connections/%E0%A4%A')).toBeNull();
        expect(['/connections', '/connections/', '/connections/a'].every(isConnectionsPathname)).toBe(true);
        expect(['/', '/workbooks/a', '/connections/a/b', '/connectionsx'].some(isConnectionsPathname)).toBe(false);
        // It names no workbook
        expect(workbookIdFromPathname('/connections/a')).toBeNull();
    });

    it('tells the pages that belong to no workbook', () => {
        expect(['/workbooks', '/workbooks/'].every(isWorkbooksPathname)).toBe(true);
        expect(['/workbooks', '/connections', '/connections/a'].every(keepsWorkbook)).toBe(true);
        expect(['/', '/workbooks/a', '/workbooks/a/shell'].some(keepsWorkbook)).toBe(false);
        expect(workbookIdFromPathname('/workbooks')).toBeNull();
    });

    it('names a relation in the query', () => {
        for (const relation of [{ database: 'hive', schema: 'a.b', table: 'x "&= y' }, { database: '', schema: '', table: 'loose' }]) {
            expect(relationFromSearch(relationSearch(relation))).toEqual(relation);
        }
        expect(relationSearch({ database: '', schema: '', table: 'loose' })).toBe('?table=loose');
        expect(relationFromSearch('?database=hive')).toBeNull();
    });
});

describe('useRouterNavigate', () => {
    let root: ReturnType<typeof createTestRoot> | null = null;
    afterEach(() => {
        root?.unmount();
        root = null;
    });

    const LOADING_WORKBOOK: RouteContext = {
        workbookId: 's0',
        openingWorkbook: true,
    };

    /// Navigate from the route of workbook s0 and return the path and the context of the next location.
    /// The router navigates in a transition, so we wait for the next route context.
    async function navigateFrom(context: RouteContext, target: RouteTarget, search = '', from = workbookPath('s0')) {
        const current = { navigate: null as ReturnType<typeof useRouterNavigate> | null, pathname: '', search: '', context: null as RouteContext | null };
        function Probe() {
            current.navigate = useRouterNavigate();
            current.pathname = useLocation().pathname;
            current.search = useLocation().search;
            current.context = useRouteContext();
            return null;
        }
        root?.unmount();
        root = createTestRoot();
        root.render(
            <RuntimeContextProvider value={fakeRuntime()}>
                <MemoryRouter initialEntries={[{ pathname: from, search, state: context }]}>
                    <Probe />
                </MemoryRouter>
            </RuntimeContextProvider>,
        );
        const before = current.context;
        act(() => current.navigate!(target));
        await vi.waitFor(() => expect(current.context).not.toBe(before));
        return { pathname: current.pathname, search: current.search, context: current.context };
    }

    it.each([
        ['shell', 's0', '/workbooks/s0/shell'],
        ['shell', 's1', '/workbooks/s1/shell'],
        ['agent', 's0', '/workbooks/s0/agent'],
        ['agent', 's1', '/workbooks/s1/agent'],
    ] as const)('goes from the %s of s0 to the workbook %s at %s', async (area, workbookId, pathname) => {
        const next = await navigateFrom(LOADING_WORKBOOK, { type: SELECT_WORKBOOK, value: workbookId }, '', workbookPath('s0', area));
        expect(next.pathname).toBe(pathname);
    });

    it.each<[string, RouteTarget, string, Partial<RouteContext>]>([
        ['a workbook path', { type: WORKBOOK_PATH, value: 's1' }, '/workbooks/s1', { workbookId: 's1', openingWorkbook: true }],
        ['no workbook path', { type: WORKBOOK_PATH, value: null }, '/', { workbookId: null }],
        ['a selected workbook', { type: SELECT_WORKBOOK, value: 's1' }, '/workbooks/s1', { workbookId: 's1', openingWorkbook: false }],
        ['an opened workbook', { type: OPEN_WORKBOOK, value: 's1' }, '/workbooks/s1', { openingWorkbook: true }],
        ['a link workbook', { type: OPEN_LINK_WORKBOOK, value: 's1' }, '/workbooks/s1', { workbookId: 's1', openingWorkbook: true, importedWorkbookId: null }],
        ['an imported workbook', { type: OPEN_IMPORTED_WORKBOOK, value: 's1' }, '/workbooks/s1', { workbookId: 's1', openingWorkbook: true, importedWorkbookId: 's1' }],
    ])('navigates to %s', async (_name, target, pathname, context) => {
        const next = await navigateFrom(LOADING_WORKBOOK, target);
        expect(next.pathname).toBe(pathname);
        expect(next.context).toMatchObject(context);
    });

    it.each<[string, RouteTarget, string | null]>([
        ['the loader selects it', { type: SELECT_WORKBOOK, value: 's0' }, 's0'],
        ['it opens again', { type: OPEN_WORKBOOK, value: 's0' }, 's0'],
        ['another workbook is selected', { type: SELECT_WORKBOOK, value: 's1' }, null],
        ['another workbook opens', { type: WORKBOOK_PATH, value: 's1' }, null],
        ['a link workbook opens', { type: OPEN_LINK_WORKBOOK, value: 's0' }, null],
    ])('keeps an imported workbook only while it shows: %s', async (_name, target, importedWorkbookId) => {
        const imported = { ...LOADING_WORKBOOK, importedWorkbookId: 's0' };
        expect((await navigateFrom(imported, target)).context?.importedWorkbookId).toBe(importedWorkbookId);
    });

    it('keeps the page of the connections with another workbook', async () => {
        const next = await navigateFrom(LOADING_WORKBOOK, { type: KEEP_PAGE, value: 's1' }, '?table=t', connectionsPath('c'));
        expect([next.pathname, next.search]).toEqual([connectionsPath('c'), '?table=t']);
        expect(next.context).toMatchObject({ workbookId: 's1', openingWorkbook: false });
    });

    it('settles an imported workbook in place', async () => {
        const imported = { ...LOADING_WORKBOOK, openingWorkbook: false, importedWorkbookId: 's0' };
        const next = await navigateFrom(imported, { type: SETTLE_IMPORTED_WORKBOOK, value: null }, '?view=dashboard');
        expect(next.pathname).toBe('/workbooks/s0');
        expect(next.search).toBe('?view=dashboard');
        expect(next.context).toEqual({ workbookId: 's0', openingWorkbook: false, importedWorkbookId: null });
    });

    it('reads a default context without route state', () => {
        const current = { context: null as RouteContext | null };
        function Probe() {
            current.context = useRouteContext();
            return null;
        }
        root = createTestRoot();
        root.render(<MemoryRouter initialEntries={['/workbooks/s2']}><Probe /></MemoryRouter>);
        expect(current.context).toEqual({
            workbookId: 's2',
            openingWorkbook: false,
            importedWorkbookId: null,
        });
    });
});
