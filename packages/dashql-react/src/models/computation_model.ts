import * as React from 'react';
import * as arrow from 'apache-arrow';

import type * as core from '@akohn/dashql';
import type { ComputationView } from '@akohn/dashql';
import type { ResultRowWindow } from '@akohn/dashql/runtime';
import type { SummaryTables } from '@akohn/dashql/platform/compute/computation_types';

import { useRuntime } from '../hooks.js';

// The model of the computation of a result table (docs/agents/writing_components.md): what the data table shows of it
// and what it can do with it. The views, the handles of the Arrow tables and the actions of the runtime stay in this
// module.

/// The computation of a result table as a component shows it, and what the component can do with it
export interface ComputationModel {
    /// The computation: its columns, summaries, filters, ordering and searches, with the handles of their tables
    readonly computation: ComputationView;
    /// The Arrow tables of the handles of the computation
    readonly tables: SummaryTables;

    /// Change the computation: filter, order, search, ask for summaries
    dispatch(action: core.ComputationAction): core.DispatchOutcome;
    /// Read a window of the rows that show: those that pass the filters and the data search, in the order of the
    /// ordering, from `offset`, at most `limit`
    readRows(offset: number, limit: number): Promise<ResultRowWindow>;
    /// Read rows of the result in its order, from `offset`, at most `limit`, without the columns of the computation.
    /// The filters, the searches and the ordering don't apply, e.g. the last rows of a KPI card. With `rowNumbers` the
    /// row numbers follow the fields, e.g. for the cross filters of a chart.
    previewRows(offset: number, limit: number, rowNumbers: boolean): Promise<arrow.Table>;
}

export type { ResultRowWindow };

/// The model of a computation, null without one. It renders again when the computation changes and no other.
export function useComputationModel(computation: ComputationView | null | undefined): ComputationModel | null {
    const runtime = useRuntime();
    return React.useMemo(() => {
        if (computation == null) return null;
        const tableId = computation.tableId;
        return {
            computation,
            tables: runtime,
            dispatch: action => runtime.dispatch({ computation: tableId }, action),
            readRows: (offset, limit) => runtime.readResultRows(tableId, offset, limit),
            previewRows: async (offset, limit, rowNumbers) => arrow.tableFromIPC(await runtime.previewResult(tableId, offset, limit, rowNumbers)),
        };
    }, [runtime, computation]);
}
