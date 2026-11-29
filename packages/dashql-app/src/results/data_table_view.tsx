import * as React from 'react';

import { DataTable, TableColumnHeader, type DataTableProps } from '@akohn/dashql-react/components/data_table/data_table';

import { CellDetailOverlay } from './cell_detail_overlay.js';

type Props = Omit<DataTableProps, 'cellDetail'>;

/// The data table of a computation model (`DataTable` of @akohn/dashql-react): the column plots unless the caller asks
/// for the names of the columns only, and the detail of a cell in the overlay of the app with its SQL and plan views
export function DataTableView(props: Props) {
    const columnHeader = props.columnHeader ?? TableColumnHeader.WithColumnPlots;
    return <DataTable {...props} columnHeader={columnHeader} cellDetail={CellDetailOverlay} />;
}
