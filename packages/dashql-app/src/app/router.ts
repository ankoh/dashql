import * as React from 'react';
import { useLocation, useNavigate } from "react-router-dom";
import { VariantKind } from "@akohn/dashql/platform/utils/variant";
import { useRuntime, useWorkbook } from "@akohn/dashql-react/hooks";

/// The workbook of a route. The setup of the app is not part of it, the app loader holds it.
export interface RouteContext {
    /// The focused workbook id
    workbookId: string | null;
    /// Is the workbook being opened? The app loader selects it once the app is set up.
    openingWorkbook: boolean;
    /// The workbook that was just imported from outside the app, a dropped file or a shared link. While it shows, its
    /// dashboard or dataflow opens without the workbench. Where the workbook comes from decides that, not the workbook.
    importedWorkbookId?: string | null;
}

export const WORKBOOK_PATH = Symbol("NAVIGATE_WORKBOOK");
export const SELECT_WORKBOOK = Symbol("SELECT_WORKBOOK");
export const OPEN_LINK_WORKBOOK = Symbol("OPEN_LINK_WORKBOOK");
export const OPEN_IMPORTED_WORKBOOK = Symbol("OPEN_IMPORTED_WORKBOOK");
export const SETTLE_IMPORTED_WORKBOOK = Symbol("SETTLE_IMPORTED_WORKBOOK");
export const OPEN_WORKBOOK = Symbol("OPEN_WORKBOOK");
export const OPEN_EPHEMERAL_WORKBOOK = Symbol("OPEN_EPHEMERAL_WORKBOOK");
export const PROMOTE_WORKBOOK = Symbol("PROMOTE_WORKBOOK");
export const KEEP_PAGE = Symbol("KEEP_PAGE");

/// What shows in place of the views of a workbook, a part of its path: `/workbooks/<id>/shell`
export type WorkbookArea = 'shell' | 'agent';
export const WORKBOOK_AREAS: readonly WorkbookArea[] = ['shell', 'agent'];

const WORKBOOK_PATHNAME = new RegExp(`^/workbooks/([^/]+)(?:/(${WORKBOOK_AREAS.join('|')}))?/?$`);

export function workbookPath(workbookId: string, area: WorkbookArea | null = null): string {
    return `/workbooks/${encodeURIComponent(workbookId)}${area == null ? '' : `/${area}`}`;
}

export function workbookIdFromPathname(pathname: string): string | null {
    const match = WORKBOOK_PATHNAME.exec(pathname);
    if (match == null) return null;
    try {
        return decodeURIComponent(match[1]);
    } catch {
        return null;
    }
}

export function workbookAreaFromPathname(pathname: string): WorkbookArea | null {
    return (WORKBOOK_PATHNAME.exec(pathname)?.[2] ?? null) as WorkbookArea | null;
}

/// The path of the list of the workbooks, a page of a compact window. A wide one has the list next to a workbook.
export const WORKBOOKS_PATH = '/workbooks';

export function isWorkbooksPathname(pathname: string): boolean {
    return /^\/workbooks\/?$/.test(pathname);
}

/// Is a path one of the pages that belong to no workbook, the connections or the list of the workbooks? The route
/// context keeps the workbook that the other pages go back to.
export function keepsWorkbook(pathname: string): boolean {
    return isWorkbooksPathname(pathname) || isConnectionsPathname(pathname);
}

const CONNECTIONS_PATHNAME = /^\/connections(?:\/([^/]+))?\/?$/;

/// The path of the page of the connections, or of one of them. The page belongs to no workbook, the route context keeps
/// the workbook that the other pages go back to.
export function connectionsPath(connectionId: string | null = null): string {
    return connectionId == null ? '/connections' : `/connections/${encodeURIComponent(connectionId)}`;
}

export function isConnectionsPathname(pathname: string): boolean {
    return CONNECTIONS_PATHNAME.test(pathname);
}

/// The connection of a path of the page of the connections, null for the list and another path
export function connectionIdFromPathname(pathname: string): string | null {
    const connectionId = CONNECTIONS_PATHNAME.exec(pathname)?.[1];
    if (connectionId == null) return null;
    try {
        return decodeURIComponent(connectionId);
    } catch {
        return null;
    }
}

/// The names of a relation in a catalog. The database and the schema of a relation that a script declares without them
/// are empty.
export interface RelationNames {
    database: string;
    schema: string;
    table: string;
}

/// The query of the path of a connection that shows a relation of its catalog
export function relationSearch(relation: RelationNames): string {
    const params = new URLSearchParams();
    if (relation.database !== '') params.set('database', relation.database);
    if (relation.schema !== '') params.set('schema', relation.schema);
    params.set('table', relation.table);
    return `?${params.toString()}`;
}

/// The relation that the query of a path names, null without one
export function relationFromSearch(search: string): RelationNames | null {
    const params = new URLSearchParams(search);
    const table = params.get('table');
    return table ? { database: params.get('database') ?? '', schema: params.get('schema') ?? '', table } : null;
}

/// The path that a navigation to a workbook goes to. An open shell or agent stays open and shows the one of
/// the workbook.
function nextWorkbookPath(pathname: string, workbookId: string): string {
    return workbookPath(workbookId, workbookAreaFromPathname(pathname));
}

export type RouteTarget =
    VariantKind<typeof WORKBOOK_PATH, string | null>
    | VariantKind<typeof SELECT_WORKBOOK, string>
    | VariantKind<typeof OPEN_LINK_WORKBOOK, string>
    | VariantKind<typeof OPEN_IMPORTED_WORKBOOK, string>
    | VariantKind<typeof SETTLE_IMPORTED_WORKBOOK, null>
    | VariantKind<typeof OPEN_WORKBOOK, string>
    | VariantKind<typeof OPEN_EPHEMERAL_WORKBOOK, string>
    | VariantKind<typeof PROMOTE_WORKBOOK, string>
    | VariantKind<typeof KEEP_PAGE, string>
    ;

/// The imported workbook of a route stays imported only while the route keeps showing it
function keptImport(context: RouteContext, workbookId: string | null): string | null {
    return context.importedWorkbookId != null && context.importedWorkbookId === workbookId ? context.importedWorkbookId : null;
}

export function useRouteContext() {
    const location = useLocation();
    const route = location.state as RouteContext;
    const pathname = location.pathname;
    // Memoized on the location, callers depend on the context in callbacks and effects
    return React.useMemo(() => {
        if (!route) {
            return {
                workbookId: workbookIdFromPathname(pathname),
                openingWorkbook: false,
                importedWorkbookId: null,
            };
        } else {
            return {
                workbookId: route.workbookId ?? null,
                openingWorkbook: route.openingWorkbook ?? false,
                importedWorkbookId: route.importedWorkbookId ?? null,
            };
        }
    }, [route, pathname]);
}

export function useRouterNavigate() {
    const navigate = useNavigate();
    const location = useLocation();
    const context = useRouteContext();
    const runtime = useRuntime();
    return React.useCallback((route: RouteTarget) => {
        switch (route.type) {
            case WORKBOOK_PATH:
                navigate(route.value == null ? "/" : nextWorkbookPath(location.pathname, route.value), {
                    state: {
                        workbookId: route.value ?? null,
                        openingWorkbook: context.openingWorkbook,
                        importedWorkbookId: keptImport(context, route.value),
                    } satisfies RouteContext
                });
                break;
            case SELECT_WORKBOOK:
                navigate(nextWorkbookPath(location.pathname, route.value), {
                    state: {
                        workbookId: route.value,
                        openingWorkbook: false,
                        importedWorkbookId: keptImport(context, route.value),
                    } satisfies RouteContext
                });
                break;
            case OPEN_WORKBOOK:
                navigate(nextWorkbookPath(location.pathname, route.value), {
                    state: {
                        workbookId: route.value,
                        openingWorkbook: true,
                        importedWorkbookId: keptImport(context, route.value),
                    } satisfies RouteContext
                });
                break;
            case OPEN_LINK_WORKBOOK:
                // A workbook arrived via a shared link and has been restored into the registries.
                // Start the common opening flow atomically so embedded connections can initialize
                // without briefly showing the connection setup screen.
                navigate(nextWorkbookPath(location.pathname, route.value), {
                    state: {
                        workbookId: route.value,
                        openingWorkbook: true,
                        importedWorkbookId: null,
                    } satisfies RouteContext
                });
                break;
            case OPEN_IMPORTED_WORKBOOK:
                // Like a link workbook, a dropped file or a shared link that the user just imported. The workbook
                // remembers in the route where it came from, see `importedWorkbookId`.
                navigate(nextWorkbookPath(location.pathname, route.value), {
                    state: {
                        workbookId: route.value,
                        openingWorkbook: true,
                        importedWorkbookId: route.value,
                    } satisfies RouteContext
                });
                break;
            case SETTLE_IMPORTED_WORKBOOK:
                // The imported workbook becomes one like any other, e.g. once the user shows the workbench. Keeps the
                // view of the URL.
                navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, {
                    replace: true,
                    state: {
                        workbookId: context.workbookId,
                        openingWorkbook: context.openingWorkbook,
                        importedWorkbookId: null,
                    } satisfies RouteContext
                });
                break;
            case OPEN_EPHEMERAL_WORKBOOK:
                // The greeter stays at the root until a script promotes the workbook. The startup replaces its entry.
                // The greeter also replaces the entry of a workbook that is gone, going back to it would only open the
                // greeter again.
                // The workbook is not opening, the loader would open the path of the workbook.
                navigate("/", {
                    replace: location.pathname === "/"
                        || (context.workbookId != null && runtime.store.get('workbook', context.workbookId) == null),
                    state: {
                        workbookId: route.value,
                        openingWorkbook: false,
                        importedWorkbookId: null,
                    } satisfies RouteContext
                });
                break;
            case KEEP_PAGE:
                // The connections or the list of the workbooks stays, e.g. at the startup, with a workbook that the
                // other pages go back to
                navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, {
                    replace: true,
                    state: {
                        workbookId: route.value,
                        openingWorkbook: false,
                        importedWorkbookId: null,
                    } satisfies RouteContext
                });
                break;
            case PROMOTE_WORKBOOK:
                // Replaces the root, going back would promote the workbook again
                navigate(nextWorkbookPath(location.pathname, route.value), {
                    replace: true,
                    state: {
                        workbookId: route.value,
                        openingWorkbook: false,
                        importedWorkbookId: keptImport(context, route.value),
                    } satisfies RouteContext
                });
                break;
        }
    }, [navigate, context, location, runtime]);
}

/// Show the page of the connections, a connection or a relation of its catalog, a step of the history. The other pages
/// go back to the workbook of the route.
export function useShowConnections(): (connectionId: string | null, relation?: RelationNames) => void {
    const navigate = useNavigate();
    const location = useLocation();
    return React.useCallback((connectionId: string | null, relation?: RelationNames) => {
        const pathname = connectionsPath(connectionId);
        const search = relation == null ? '' : relationSearch(relation);
        if (pathname !== location.pathname || search !== location.search) navigate({ pathname, search }, { state: location.state });
    }, [navigate, location]);
}

/// Select the workbook that is opening, once the app shows it, see `openingWorkbook` of the route context. The app
/// loader does it. An entry of the history may name a workbook that is gone, it selects nothing.
export function useSelectOpeningWorkbook(): void {
    const navigate = useRouterNavigate();
    const context = useRouteContext();
    const openingWorkbookId = useWorkbook(context.openingWorkbook ? context.workbookId : null)?.workbookId ?? null;
    React.useEffect(() => {
        if (openingWorkbookId != null) navigate({ type: SELECT_WORKBOOK, value: openingWorkbookId });
    }, [navigate, openingWorkbookId]);
}
