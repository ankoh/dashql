import * as React from 'react';
import type * as core from '@akohn/dashql';

import { CONNECTOR_INFOS, type ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import type { WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';

import { useRuntime, useWorkbookList } from '@akohn/dashql-react/hooks';
import { useScriptSelection } from './scripts/script_selection.js';

// Creating and deleting workbooks in the app: the commands of the runtime with what the app adds, the file name of a
// new workbook after its connector and the selection that forgets a deleted workbook.

/// A workbook that was refused a load: the workbook id of its entry, a title, the connector of its first connection, the
/// code of the validation error and its explanation
export type InvalidWorkbook = core.RestoredInvalidWorkbook;

/// The workbooks that were refused a load
export interface InvalidWorkbooks {
    /// The invalid workbooks (workbookId -> reason)
    invalidWorkbooks: ReadonlyMap<string, InvalidWorkbook>;
    /// Delete the files of an invalid workbook and drop it from the list
    deleteInvalidWorkbook: (workbookId: string) => Promise<void>;
}

const NO_INVALID_WORKBOOKS: ReadonlyMap<string, InvalidWorkbook> = new Map();

/// The workbooks that were refused a load, from the list of the workbooks
export function useInvalidWorkbooks(): InvalidWorkbooks {
    const runtime = useRuntime();
    const list = useWorkbookList();
    const invalid = list?.invalidWorkbooks;
    const invalidWorkbooks = React.useMemo(() => {
        if (invalid == null || invalid.length === 0) return NO_INVALID_WORKBOOKS;
        return new Map(invalid.map(workbook => [workbook.workbookId, workbook]));
    }, [invalid]);
    const deleteInvalidWorkbook = React.useCallback((workbookId: string) => runtime.deleteInvalidWorkbook(workbookId), [runtime]);
    return React.useMemo(() => ({ invalidWorkbooks, deleteInvalidWorkbook }), [invalidWorkbooks, deleteInvalidWorkbook]);
}

/// Create a workbook without scripts on a connection and write its first manifest, returns its view. The file name of
/// the workbook follows its connector.
export function useCreateWorkbook(): (connectionId: string, name: string, ephemeral: boolean) => WorkbookScripts {
    const runtime = useRuntime();
    return React.useCallback((connectionId: string, name: string, ephemeral: boolean) => {
        const connectorType = runtime.store.get('connection', connectionId)?.connectorType as ConnectorType | undefined;
        const originalFileName = connectorType == null ? undefined : CONNECTOR_INFOS[connectorType]?.names.fileShort;
        return runtime.createWorkbook(connectionId, name, ephemeral, originalFileName);
    }, [runtime]);
}

/// Delete a workbook with its files, see `removeWorkbook` of the runtime: its scripts leave the catalogs of their
/// connections and the computations of the results of its queries go. The selection of the app forgets it. Rejects
/// with what the storage failed with, the workbook stays then.
export function useDeleteWorkbook(): (workbookId: string) => Promise<void> {
    const runtime = useRuntime();
    const selection = useScriptSelection();
    return React.useCallback(async (workbookId: string) => {
        await runtime.removeWorkbook(workbookId);
        selection.forget(workbookId);
    }, [runtime, selection]);
}
