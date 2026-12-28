import * as React from 'react';

import { useLocation } from 'react-router-dom';

import type { ModifyWorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';

import { useConnection, useConnectionViews, useRuntime, useWorkbook } from '@akohn/dashql-react/hooks';
import { useLogger } from '../host/logger_provider.js';
import { PROMOTE_WORKBOOK, useRouteContext, useRouterNavigate } from '../app/router.js';

import { logWorkbookEvent, type ReportWorkbookEvent, type WorkbookEvent } from './status/workbook_events.js';
import { WorkbookViewsPage } from './views/workbook_views_page.js';
import { AgentPage } from '../agent/page/agent_page.js';
import { ConnectionsPage } from '../connections/page/connections_page.js';
import { WorkbookViewMode, searchNamesView, showsWorkbookView, useWorkbookViewMode, viewModeOfDefaultView } from './workbook_view_mode.js';

const WorkbookShellsPage = React.lazy(() => import('./shell/workbook_shells_page.js'));

const LOG_CTX = 'workbook_page';

type ViewsProps = React.ComponentProps<typeof WorkbookViewsPage>;
type AgentProps = React.ComponentProps<typeof AgentPage>;
type ConnectionsProps = React.ComponentProps<typeof ConnectionsPage>;
type ShellsProps = React.ComponentProps<typeof WorkbookShellsPage>;

const renderViews = (props: ViewsProps) => <WorkbookViewsPage {...props} />;
const renderShells = (props: ShellsProps) => <WorkbookShellsPage {...props} />;
const renderAgent = (props: AgentProps) => <AgentPage {...props} />;
const renderConnections = (props: ConnectionsProps) => <ConnectionsPage {...props} />;

interface Props {
    /// The views of the workbook, its feed, dashboard and dataflow, the views page by default. A test shows a stand-in,
    /// the views page needs the whole app.
    views?: (props: ViewsProps) => React.ReactNode;
    /// The shells of the workbook, the shells page by default, loaded once a shell opens
    shells?: (props: ShellsProps) => React.ReactNode;
    /// The agent, its page by default
    agent?: (props: AgentProps) => React.ReactNode;
    /// The connections, their page by default
    connections?: (props: ConnectionsProps) => React.ReactNode;
}

export const WorkbookPage: React.FC<Props> = ({ views = renderViews, shells = renderShells, agent = renderAgent, connections = renderConnections }: Props) => {
    const route = useRouteContext();
    const logger = useLogger();
    const workbookScripts = useWorkbook(route.workbookId ?? null);
    const runtime = useRuntime();
    const modifyWorkbookScripts = React.useCallback<ModifyWorkbookScripts>(
        // The page below shows only with a workbook
        action => runtime.dispatch({ workbook: route.workbookId! }, action),
        [runtime, route.workbookId],
    );
    // The connections that the scripts of the workbook run on, and the one the next script runs on. The map keeps its
    // identity while these connections are unchanged, a change of another connection doesn't render the views page.
    const workbookConnections = useConnectionViews(workbookScripts?.connectionIds);
    const scriptConnections = React.useMemo(
        () => new Map((workbookConnections ?? []).map(connection => [connection.connectionId, connection])),
        [workbookConnections],
    );
    const conn = useConnection(workbookScripts?.nextScriptConnectionId ?? null);
    const { mode: workbookMode, setMode: setWorkbookMode } = useWorkbookViewMode();
    const workbookPageVisible = showsWorkbookView(workbookMode);
    // The connection of the visible shell, the connection of the next script until another one is picked.
    // Kept while the shell is closed, the shell reopens on the picked connection of the workbook.
    const [shellPick, setShellPick] = React.useState<{ workbookId: string; connectionId: string } | null>(null);
    const shellConnectionId = shellPick != null && shellPick.workbookId === route.workbookId ? shellPick.connectionId : null;
    const shellConnection = useConnection(shellConnectionId) ?? conn;

    // What happened last in the workbooks, for the bar of Wobble. Held here, above the views of the workbooks: a workbook
    // that shows again tells it again.
    const [lastEvents, setLastEvents] = React.useState<ReadonlyMap<string, WorkbookEvent>>(() => new Map());
    const reportEvent = React.useCallback<ReportWorkbookEvent>((workbookId, event) => {
        logWorkbookEvent(logger, workbookId, event);
        setLastEvents(events => new Map(events).set(workbookId, event));
    }, [logger]);

    React.useEffect(() => {
        if (route.workbookId === null) {
            logger.warn('missing workbook id', {}, LOG_CTX);
        }
    }, [route.workbookId, logger]);

    // The greeter stays at the root until a script promotes its workbook
    const navigate = useRouterNavigate();
    const location = useLocation();
    const pathname = location.pathname;
    // A workbook opens in its default view, e.g. the dashboard of a shared workbook: once whenever the page shows
    // another workbook. A URL that names a view keeps it, the shell and the agent stay open. A workbook that is still opening
    // waits until the app loader selects it, the selection moves to the path of the workbook and would drop the view.
    const shownWorkbookId = route.openingWorkbook ? null : workbookScripts?.workbookId ?? null;
    const defaultMode = viewModeOfDefaultView(workbookScripts?.defaultView);
    const openedWorkbookId = React.useRef<string | null>(null);
    const openDefaultView = React.useEffectEvent(() => {
        if (searchNamesView(location.search) || !workbookPageVisible) return;
        if (workbookMode !== defaultMode) setWorkbookMode(defaultMode);
    });
    React.useEffect(() => {
        if (shownWorkbookId == null || openedWorkbookId.current === shownWorkbookId) return;
        openedWorkbookId.current = shownWorkbookId;
        openDefaultView();
    }, [shownWorkbookId]);
    const promotedWorkbookId = workbookScripts != null && !workbookScripts.ephemeral && pathname === '/' ? workbookScripts.workbookId : null;
    React.useEffect(() => {
        if (promotedWorkbookId != null) navigate({ type: PROMOTE_WORKBOOK, value: promotedWorkbookId });
    }, [navigate, promotedWorkbookId]);

    // The shell, the agent or the connections in place of the views. The views page is memoized, the element changes with what it shows.
    const workbookId = workbookScripts?.workbookId ?? null;
    const shellConnectionShown = shellConnection?.connectionId ?? null;
    const area = React.useMemo(() => {
        if (workbookId == null) return null;
        if (workbookMode === WorkbookViewMode.Agent) return agent({ workbookId });
        if (workbookMode === WorkbookViewMode.Connections) return connections({ workbookId });
        if (workbookMode !== WorkbookViewMode.Shell) return null;
        return (
            <React.Suspense fallback={<div role="status" style={{ padding: '12px', color: 'var(--shell_fg)' }}><strong>[ RUN ]</strong> Loading shell</div>}>
                <React.Fragment key={workbookId}>
                    {shells({
                        workbookId,
                        connectionId: shellConnectionShown,
                        onPickConnection: connectionId => setShellPick({ workbookId, connectionId }),
                    })}
                </React.Fragment>
            </React.Suspense>
        );
    }, [agent, connections, shells, shellConnectionShown, workbookId, workbookMode]);

    if (route.workbookId === null || workbookScripts == null) {
        return <div />;
    }
    return views({
        workbookScripts,
        modifyWorkbookScripts,
        connection: conn ?? null,
        scriptConnections,
        area,
        lastEvent: lastEvents.get(workbookScripts.workbookId) ?? null,
        onEvent: reportEvent,
    });
};
