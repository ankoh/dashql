import * as React from 'react';
import { NavigationType, useLocation, useNavigationType } from 'react-router-dom';
import { KEEP_CONNECTIONS, isConnectionsPathname, OPEN_EPHEMERAL_WORKBOOK, useRouteContext, useRouterNavigate } from '../app/router.js';
import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { findEmbeddedConnection, newWorkbookConnection } from '../connections/embedded_connection.js';
import { getHyperLinkTabState } from '../connections/hyper/hyper_link.js';
import {
    EPHEMERAL_WORKBOOK_NAME,
    WorkbookScripts,
} from '@akohn/dashql/platform/workbook/workbook_scripts';
import { useCreateWorkbook } from './workbook_lifecycle.js';
import { useRuntime } from '@akohn/dashql-react/hooks';

/// Create a workbook whose first script runs on a connection, a workbook without a name gets a free one
export type WorkbookCreation = (database: ConnectionState, name?: string) => WorkbookScripts;

export function useWorkbookCreation(): WorkbookCreation {
    const allocate = useCreateWorkbook();
    const runtime = useRuntime();
    return React.useCallback((database: ConnectionState, name?: string) => {
        // The runtime names a free name, the ephemeral workbook gives up its name
        return allocate(database.connectionId, name ?? runtime.store.get('workbookList', 'root')?.nextWorkbookName ?? 'Untitled', false);
    }, [allocate, runtime]);
}

/// The ephemeral workbook of the greeter, created on the connection if there is none.
///
/// There is one at most: the app creates it at launch and again after every promotion. It keeps the connection that the
/// user picked, unless the connection is the one of a Hyper link: a link moves the workbook to its connection, and a
/// workbook on the connection of a link that is gone moves back.
export function useEphemeralWorkbook(): (database: ConnectionState) => WorkbookScripts {
    const allocate = useCreateWorkbook();
    const runtime = useRuntime();
    return React.useCallback((database: ConnectionState) => {
        const existing = [...runtime.store.all('workbook').values()].find(workbook => workbook.ephemeral);
        if (existing == null) return allocate(database.connectionId, EPHEMERAL_WORKBOOK_NAME, true);
        const current = existing.nextScriptConnectionId ?? null;
        const currentLinked = current == null ? false : runtime.store.get('connection', current)?.hyperLink ?? false;
        if (current !== database.connectionId && (getHyperLinkTabState().current === database.connectionId || currentLinked)) {
            runtime.dispatch({ workbook: existing.workbookId }, { kind: 'setPendingConnection', value: { connectionId: database.connectionId } });
        }
        return existing;
    }, [allocate, runtime]);
}

/// The ephemeral workbook on the connection that new workbooks start on, null before the app set up its connections
export function useEnsureEphemeralWorkbook(): () => WorkbookScripts | null {
    const runtime = useRuntime();
    const ephemeralWorkbook = useEphemeralWorkbook();
    return React.useCallback(() => {
        const connections = runtime.store.all('connection');
        const embedded = findEmbeddedConnection(connections.values());
        if (embedded == null) return null;
        const allocate = runtime.createConnection.bind(runtime);
        return ephemeralWorkbook(newWorkbookConnection(connections, allocate, getHyperLinkTabState().current));
    }, [ephemeralWorkbook, runtime]);
}

/// Open the greeter, the feed of the ephemeral workbook at the root of the app
export function useOpenGreeter(): () => void {
    const ensureEphemeralWorkbook = useEnsureEphemeralWorkbook();
    const navigate = useRouterNavigate();
    return React.useCallback(() => {
        const workbook = ensureEphemeralWorkbook();
        if (workbook == null) return;
        navigate({ type: OPEN_EPHEMERAL_WORKBOOK, value: workbook.workbookId });
    }, [ensureEphemeralWorkbook, navigate]);
}

/// Open the greeter when the user goes back or forward in the history to a workbook that is gone, e.g. a deleted one.
/// Only a move in the history counts that arrives once the app `opened` its first workbook:
/// the start of the app, and an import navigate to their workbook themselves, and a workbook that is deleted
/// while it is shown is left by the command that deletes it.
export function useGreeterOfGoneWorkbook(opened: boolean): void {
    const runtime = useRuntime();
    const location = useLocation();
    const navigationType = useNavigationType();
    const { workbookId } = useRouteContext();
    const openGreeter = useOpenGreeter();
    const ensureEphemeralWorkbook = useEnsureEphemeralWorkbook();
    const navigate = useRouterNavigate();
    const arrive = React.useEffectEvent(() => {
        if (!opened || navigationType !== NavigationType.Pop) return;
        if (workbookId != null && runtime.store.get('workbook', workbookId) != null) return;
        // The page of the connections shows without its workbook
        const greeter = isConnectionsPathname(location.pathname) ? ensureEphemeralWorkbook() : null;
        if (greeter != null) navigate({ type: KEEP_CONNECTIONS, value: greeter.workbookId });
        else openGreeter();
    });
    React.useEffect(() => arrive(), [location]);
}
