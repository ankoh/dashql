import * as React from 'react';

import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { KeyEventHandler, useKeyEvents } from '@akohn/dashql-react/dom/key_events';
import { isCloudPreview, type ScriptData, type WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { useScriptSelection } from './script_selection.js';
import type { ScriptRef } from '@akohn/dashql/platform/workbook/script_types';
import { useLogger } from '../../host/logger_provider.js';
import { useRouteContext } from '../../app/router.js';
import { useConnectionViews, useOptionalRuntime, useScriptRun, useWorkbook, useWorkbookExecution } from '@akohn/dashql-react/hooks';
import { connectionHealthKey, WorkbookConnectionAttentionContext, useWorkbookConnectionAttention } from '../connections/workbook_connection_attention.js';
import { WorkbookViewMode, useWorkbookViewMode } from '../workbook_view_mode.js';

const LOG_CTX = "workbook_commands";

/// The data of the selected script and the connection it runs on, the connection of the next script without a selected
/// script
function selectedScriptConnection(
    workbookScripts: WorkbookScripts,
    entry: ScriptRef | undefined,
    readConnection: (connectionId: string) => ConnectionState | null,
    readScript: (scriptKey: number) => ScriptData | null,
): { scriptData: ScriptData | undefined; scriptConnection: ConnectionState | null } {
    const scriptData = entry != null ? readScript(entry.scriptId) ?? undefined : undefined;
    const connectionId = scriptData?.connectionId ?? workbookScripts.nextScriptConnectionId ?? null;
    const scriptConnection = connectionId == null ? null : readConnection(connectionId);
    return { scriptData, scriptConnection };
}

interface Props {
    children?: React.ReactElement | React.ReactElement[];
    dependencies?: WorkbookCommandsDependencies;
}

export interface WorkbookCommandsDependencies {
    useWorkbook: typeof useWorkbook;
    useConnectionsOfWorkbook: typeof useConnectionsOfWorkbook;
    useConnectionReader: typeof useConnectionReader;
    useRefreshCatalog: typeof useRefreshCatalog;
    useLogger: typeof useLogger;
    useWorkbookViewMode: typeof useWorkbookViewMode;
    useScriptReader: typeof useScriptReader;
    useScriptRun: typeof useScriptRun;
    useWorkbookExecution: typeof useWorkbookExecution;
}

/// Read a script of the last flush without subscribing to it
function useScriptReader(): (scriptKey: number) => ScriptData | null {
    const runtime = useOptionalRuntime();
    return React.useCallback((scriptKey: number) => runtime?.store.get('script', scriptKey) ?? null, [runtime]);
}

/// Read a connection of the last flush without subscribing to it
function useConnectionReader(): (connectionId: string) => ConnectionState | null {
    const runtime = useOptionalRuntime();
    return React.useCallback((connectionId: string) => (runtime?.store.get('connection', connectionId) ?? null) as ConnectionState | null, [runtime]);
}

/// Refresh the catalog of a connection, `force` refreshes the whole catalog. Without a runtime nothing is refreshed.
function useRefreshCatalog(): (connectionId: string, force: boolean) => void {
    const runtime = useOptionalRuntime();
    return React.useCallback((connectionId: string, force: boolean) => runtime?.refreshCatalog(connectionId, force), [runtime]);
}

/// The connections that a workbook uses, from the view of the workbook: the connections of its scripts, then its
/// pending connection. Null while one of them is unknown.
function useConnectionsOfWorkbook(workbookId: string | null): ConnectionState[] | null {
    return useConnectionViews(useWorkbook(workbookId)?.connectionIds);
}

const DEFAULT_DEPENDENCIES: WorkbookCommandsDependencies = {
    useWorkbook, useConnectionsOfWorkbook, useConnectionReader,
    useRefreshCatalog, useLogger, useWorkbookViewMode, useScriptReader, useScriptRun, useWorkbookExecution,
};

export const WorkbookCommands: React.FC<Props> = (props: Props) => {
    const dependencies = props.dependencies ?? DEFAULT_DEPENDENCIES;
    const route = useRouteContext();
    const logger = dependencies.useLogger();
    const viewMode = dependencies.useWorkbookViewMode().mode;

    const workbookScripts = dependencies.useWorkbook(route.workbookId ?? null);
    const connections = dependencies.useConnectionsOfWorkbook(workbookScripts?.workbookId ?? null);
    const readConnection = dependencies.useConnectionReader();
    const connectionAttention = useWorkbookConnectionAttention(workbookScripts?.workbookId ?? null, connectionHealthKey(connections));
    const refreshCatalog = dependencies.useRefreshCatalog();
    const readScript = dependencies.useScriptReader();
    const runScript = dependencies.useScriptRun();
    const execution = dependencies.useWorkbookExecution(workbookScripts?.workbookId ?? null);
    const selection = useScriptSelection();

    // The workbook and the connection change with the workbook and with every query event. Read them through a ref to
    // keep the key handlers stable.
    const latest = React.useRef({ workbookScripts, connectionAttention, refreshCatalog, viewMode, workbookId: route.workbookId, readConnection, readScript, runScript, execution });
    latest.current = { workbookScripts, connectionAttention, refreshCatalog, viewMode, workbookId: route.workbookId, readConnection, readScript, runScript, execution };

    // Ctrl+E runs the selected script: the feed runs the script, the console its script with what it needs like Execute
    // of the bar. A preview of a published workbook runs nothing.
    const executeQuery = React.useCallback(async () => {
        const { workbookScripts, connectionAttention, viewMode, workbookId, readConnection, readScript, runScript, execution } = latest.current;
        if (workbookScripts == null) {
            logger.warn("Workbook is null", {});
            return;
        }
        const selected = selection.selectedRef(workbookScripts);
        logger.info("Ctrl+E workbook command received", {
            workbookId,
            viewMode: viewMode.toString(),
            focusedFile: selected?.fileName ?? '',
        }, LOG_CTX);
        if (isCloudPreview(workbookScripts)) {
            logger.warn("Ignoring Ctrl+E in a read-only workbook", { workbookId }, LOG_CTX);
            return;
        }
        if (viewMode === WorkbookViewMode.Console) {
            // The run of the workbook that targets the script, the core refuses it while the workbook is busy
            const index = selected == null ? -1 : workbookScripts.scriptKeys.indexOf(selected.scriptId);
            if (index < 0) logger.warn("Ignoring Ctrl+E because no committed script is selected", { workbookId }, LOG_CTX);
            else execution.start({ targets: [index] });
            return;
        }
        if (viewMode !== WorkbookViewMode.Feed) {
            logger.warn("Ignoring Ctrl+E outside the feed and the console", { workbookId }, LOG_CTX);
            return;
        }
        const { scriptData, scriptConnection } = selectedScriptConnection(workbookScripts, selected, readConnection, readScript);
        if (scriptConnection == null || scriptConnection.connectionHealth !== ConnectionHealth.ONLINE) {
            connectionAttention.request();
            logger.warn("Cannot execute query command with an unhealthy connection", {
                workbookId,
                status: scriptConnection?.healthLabel ?? 'Not Started',
            }, LOG_CTX);
        } else if (!selected) {
            logger.warn("Ignoring Ctrl+E because no committed script is selected", { workbookId }, LOG_CTX);
        } else if (!scriptData) {
            logger.warn("Ignoring Ctrl+E because selected script data is missing", {
                workbookId,
                scriptKey: selected.scriptId.toString(),
            }, LOG_CTX);
        } else if (runScript == null) {
            logger.warn("Ignoring Ctrl+E without the runtime", { workbookId }, LOG_CTX);
        } else {
            await runScript(workbookScripts.workbookId, scriptData.scriptKey);
        }
    }, [logger, selection]);

    // Ctrl+R refreshes the catalog of the connection that the selected script runs on
    const refreshSelectedCatalog = React.useCallback(() => {
        const { workbookScripts, refreshCatalog, readConnection, readScript } = latest.current;
        if (workbookScripts == null) {
            logger.warn("Workbook is null", {});
            return;
        }
        const { scriptConnection } = selectedScriptConnection(workbookScripts, selection.selectedRef(workbookScripts), readConnection, readScript);
        if (scriptConnection?.connectionHealth != ConnectionHealth.ONLINE) {
            logger.warn("Cannot refresh the catalog of unhealthy connection", {}, LOG_CTX);
        } else if (scriptConnection.catalogUpdates.refreshRunning) {
            logger.debug("Catalog refresh already running", { workbookId: workbookScripts.workbookId }, LOG_CTX);
        } else {
            refreshCatalog(scriptConnection.connectionId, true);
        }
    }, [logger, selection]);

    // Create key event handlers
    const keyHandlers = React.useMemo<KeyEventHandler[]>(
        () => [
            { key: 'e', ctrlKey: true, callback: executeQuery },
            { key: 'r', ctrlKey: true, callback: refreshSelectedCatalog },
        ],
        [executeQuery, refreshSelectedCatalog],
    );

    // Setup key event handlers
    useKeyEvents(keyHandlers);

    return (
        <WorkbookConnectionAttentionContext.Provider value={connectionAttention}>
            {props.children}
        </WorkbookConnectionAttentionContext.Provider>
    );
};
