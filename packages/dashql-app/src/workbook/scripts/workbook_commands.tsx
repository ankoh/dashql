import * as React from 'react';

import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { KeyEventHandler, useKeyEvents } from '@akohn/dashql-react/dom/key_events';
import { type ScriptData, type WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { useScriptSelection } from './script_selection.js';
import type { ScriptRef } from '@akohn/dashql/platform/workbook/script_types';
import { useLogger } from '../../host/logger_provider.js';
import { useRouteContext } from '../../app/router.js';
import type { Runtime } from '@akohn/dashql/runtime';
import { useConnectionViews, useRuntime, useScriptRun, useWorkbook, useWorkbookExecution } from '@akohn/dashql-react/hooks';
import { connectionHealthKey, WorkbookConnectionAttentionContext, useWorkbookConnectionAttention } from '../connections/workbook_connection_attention.js';
import { WorkbookViewMode, useWorkbookViewMode } from '../workbook_view_mode.js';

const LOG_CTX = "workbook_commands";

/// The data of the selected script and the connection it runs on, the connection of the next script without a selected
/// script
function selectedScriptConnection(
    workbookScripts: WorkbookScripts,
    entry: ScriptRef | undefined,
    store: Runtime['store'],
): { scriptData: ScriptData | undefined; scriptConnection: ConnectionState | null } {
    const scriptData = entry != null ? store.get('script', entry.scriptId) ?? undefined : undefined;
    const connectionId = scriptData?.connectionId ?? workbookScripts.nextScriptConnectionId ?? null;
    const scriptConnection = connectionId == null ? null : store.get('connection', connectionId);
    return { scriptData, scriptConnection };
}

interface Props {
    children?: React.ReactElement | React.ReactElement[];
}

export const WorkbookCommands: React.FC<Props> = (props: Props) => {
    const runtime = useRuntime();
    const route = useRouteContext();
    const logger = useLogger();
    const viewMode = useWorkbookViewMode().mode;

    const workbookScripts = useWorkbook(route.workbookId ?? null);
    const connections = useConnectionViews(workbookScripts?.connectionIds);
    const connectionAttention = useWorkbookConnectionAttention(workbookScripts?.workbookId ?? null, connectionHealthKey(connections));
    const runScript = useScriptRun();
    const execution = useWorkbookExecution(workbookScripts?.workbookId ?? null);
    const selection = useScriptSelection();

    // The workbook and the connection change with the workbook and with every query event. Read them through a ref to
    // keep the key handlers stable.
    const latest = React.useRef({ workbookScripts, connectionAttention, viewMode, workbookId: route.workbookId, runScript, execution });
    latest.current = { workbookScripts, connectionAttention, viewMode, workbookId: route.workbookId, runScript, execution };

    // Ctrl+E runs the selected script: the feed runs the script, the console its script with what it needs like Execute
    // of the bar.
    const executeQuery = React.useCallback(async () => {
        const { workbookScripts, connectionAttention, viewMode, workbookId, runScript, execution } = latest.current;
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
        const { scriptData, scriptConnection } = selectedScriptConnection(workbookScripts, selected, runtime.store);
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
        } else {
            await runScript(workbookScripts.workbookId, scriptData.scriptKey);
        }
    }, [logger, runtime, selection]);

    // Ctrl+R refreshes the catalog of the connection that the selected script runs on
    const refreshSelectedCatalog = React.useCallback(() => {
        const { workbookScripts } = latest.current;
        if (workbookScripts == null) {
            logger.warn("Workbook is null", {});
            return;
        }
        const { scriptConnection } = selectedScriptConnection(workbookScripts, selection.selectedRef(workbookScripts), runtime.store);
        if (scriptConnection?.connectionHealth != ConnectionHealth.ONLINE) {
            logger.warn("Cannot refresh the catalog of unhealthy connection", {}, LOG_CTX);
        } else if (scriptConnection.catalogUpdates.refreshRunning) {
            logger.debug("Catalog refresh already running", { workbookId: workbookScripts.workbookId }, LOG_CTX);
        } else {
            runtime.refreshCatalog(scriptConnection.connectionId, true);
        }
    }, [logger, runtime, selection]);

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
