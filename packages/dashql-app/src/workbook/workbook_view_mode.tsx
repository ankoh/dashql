import * as React from 'react';

import { useLocation, useNavigate } from 'react-router-dom';
import { type RouteContext, type WorkbookArea, WORKBOOKS_PATH, connectionsPath, isConnectionsPathname, isWorkbooksPathname, keepsWorkbook, useRouteContext, workbookAreaFromPathname, workbookPath } from '../app/router.js';

/// How a workbook is shown
export enum WorkbookViewMode {
    /// The scripts one below the other, the view that a workbook opens in unless it names another one
    Feed = 0,
    Shell = 1,
    Dashboard = 2,
    Dataflow = 3,
    /// The scripts as tabs, the editor of one over its results, like the console of a database service. A workbook
    /// doesn't open in it.
    Console = 4,
    /// The models and the tools of the agent
    Agent = 5,
    /// The connections of the app and their catalogs, a page that belongs to no workbook (`/connections`)
    Connections = 6,
    /// The list of the workbooks in place of one, a page of a compact window (`/workbooks`)
    Workbooks = 7,
}

/// The modes in place of the views of the workbook, a part of its path
const AREA_MODES: Record<WorkbookArea, WorkbookViewMode> = {
    shell: WorkbookViewMode.Shell,
    agent: WorkbookViewMode.Agent,
};

function areaOfViewMode(mode: WorkbookViewMode): WorkbookArea | null {
    return (Object.keys(AREA_MODES) as WorkbookArea[]).find(area => AREA_MODES[area] === mode) ?? null;
}

/// Does a mode show a view of the workbook, not the shell, the agent, the connections or the list of the
/// workbooks in place of the views?
export function showsWorkbookView(mode: WorkbookViewMode): boolean {
    return areaOfViewMode(mode) == null && mode !== WorkbookViewMode.Connections && mode !== WorkbookViewMode.Workbooks;
}

/// The views besides the feed by their name: the value of the `view` query parameter, and for a view that a workbook
/// opens in the name that the workbook file stores (`defaultView`). The name is the app's, the core keeps it without
/// reading it.
const VIEW_NAMES: { mode: WorkbookViewMode; name: string; opensIn: boolean }[] = [
    { mode: WorkbookViewMode.Console, name: 'console', opensIn: false },
    { mode: WorkbookViewMode.Dashboard, name: 'dashboard', opensIn: true },
    { mode: WorkbookViewMode.Dataflow, name: 'dataflow', opensIn: true },
];
/// The views that a workbook opens in besides the feed
const DEFAULT_VIEW_NAMES = VIEW_NAMES.filter(view => view.opensIn);

/// The view mode that a workbook opens in, the feed unless it names the dashboard or the dataflow. A
/// name that the app doesn't know reads as the feed, e.g. one of a newer app.
export function viewModeOfDefaultView(view: string | null | undefined): WorkbookViewMode {
    return DEFAULT_VIEW_NAMES.find(({ name }) => name === view)?.mode ?? WorkbookViewMode.Feed;
}

/// Does a workbook open in a view mode? The feed and the views of `DEFAULT_VIEW_NAMES`, not the shell and the agent.
export function isDefaultViewMode(mode: WorkbookViewMode): boolean {
    return mode === WorkbookViewMode.Feed || DEFAULT_VIEW_NAMES.some(view => view.mode === mode);
}

/// The name of the default view of a view mode, null for the feed. The shell and the agent are no views a workbook opens in.
export function defaultViewOfViewMode(mode: WorkbookViewMode): string | null {
    return DEFAULT_VIEW_NAMES.find(view => view.mode === mode)?.name ?? null;
}

/// Does the URL name a view? A link that names one opens in it, not in the default view of the workbook.
export function searchNamesView(search: string): boolean {
    return new URLSearchParams(search).has('view');
}

export interface WorkbookViewModeContextValue {
    mode: WorkbookViewMode;
    /// Switch the mode, of the shown workbook or together with a navigation to another one
    setMode: (mode: WorkbookViewMode, workbookId?: string) => void;
}
const WORKBOOK_VIEW_MODE_CTX = React.createContext<WorkbookViewModeContextValue | null>(null);
export const useWorkbookViewMode = () => React.useContext(WORKBOOK_VIEW_MODE_CTX)!;

/// The view of the `view` query parameter, the feed if the view is unknown
export function workbookViewModeFromSearch(search: string): WorkbookViewMode {
    const value = new URLSearchParams(search).get('view');
    return VIEW_NAMES.find(({ name }) => name === value)?.mode ?? WorkbookViewMode.Feed;
}

export function workbookViewSearch(search: string, mode: WorkbookViewMode): string {
    const params = new URLSearchParams(search);
    const view = VIEW_NAMES.find(entry => entry.mode === mode);
    if (view != null) params.set('view', view.name);
    else params.delete('view');
    const next = params.toString();
    return next ? `?${next}` : '';
}

/// The navigation that shows a workbook in a mode. The views of the shown workbook replace the entry of the history, the
/// way into the shell or the agent and back is a step of it. With a workbook the navigation takes the place of the one
/// that just selected it.
export function workbookViewNavigation(
    location: { pathname: string; search: string; hash: string; state: unknown },
    shownWorkbookId: string | null,
    mode: WorkbookViewMode,
    workbookId: string | null = null,
) {
    const area = areaOfViewMode(mode);
    const target = workbookId ?? shownWorkbookId;
    const fromPage = keepsWorkbook(location.pathname);
    // The pages that belong to no workbook
    const page = mode === WorkbookViewMode.Connections ? connectionsPath() : mode === WorkbookViewMode.Workbooks ? WORKBOOKS_PATH : null;
    // The greeter keeps the root for its views
    const moves = target != null && (target !== shownWorkbookId || fromPage || area !== workbookAreaFromPathname(location.pathname));
    const pathname = page ?? (moves ? workbookPath(target, area)
        // Without a workbook the pages lead back to the greeter
        : fromPage ? '/' : location.pathname);
    // The query of the connections names a relation, the one of a workbook its view
    const search = fromPage || page != null ? '' : location.search;
    return {
        to: { pathname, search: workbookViewSearch(search, mode), hash: location.hash },
        options: {
            replace: workbookId != null || pathname === location.pathname,
            state: target === shownWorkbookId ? location.state
                : { workbookId: target, openingWorkbook: false, importedWorkbookId: null } satisfies RouteContext,
        },
    };
}

/// The mode of a location: the shell, the agent, the connections and the list of the workbooks are part of the path, the views of the workbook of
/// the query
export function workbookViewModeOfLocation(location: { pathname: string; search: string }): WorkbookViewMode {
    if (isConnectionsPathname(location.pathname)) return WorkbookViewMode.Connections;
    if (isWorkbooksPathname(location.pathname)) return WorkbookViewMode.Workbooks;
    const area = workbookAreaFromPathname(location.pathname);
    return area != null ? AREA_MODES[area] : workbookViewModeFromSearch(location.search);
}

/// The view mode of the workbook, the URL holds it
export const WorkbookViewModeProvider: React.FC<React.PropsWithChildren> = (props: React.PropsWithChildren) => {
    const location = useLocation();
    const navigate = useNavigate();
    const { workbookId: shownWorkbookId } = useRouteContext();

    const mode = workbookViewModeOfLocation(location);
    const setMode = React.useCallback((next: WorkbookViewMode, workbookId?: string) => {
        const { to, options } = workbookViewNavigation(location, shownWorkbookId, next, workbookId);
        if (workbookId != null || to.pathname !== location.pathname || to.search !== location.search) navigate(to, options);
    }, [location, navigate, shownWorkbookId]);
    const workbookViewModeValue = React.useMemo<WorkbookViewModeContextValue>(() => ({ mode, setMode }), [mode, setMode]);

    // An unknown view falls back to the feed, also in the URL
    const dropUnknownView = React.useEffectEvent(() => {
        if (!searchNamesView(location.search) || workbookViewModeFromSearch(location.search) !== WorkbookViewMode.Feed) return;
        setMode(mode);
    });
    React.useEffect(() => dropUnknownView(), [location.search]);

    return (
        <WORKBOOK_VIEW_MODE_CTX.Provider value={workbookViewModeValue}>
            {props.children}
        </WORKBOOK_VIEW_MODE_CTX.Provider>
    );
};
