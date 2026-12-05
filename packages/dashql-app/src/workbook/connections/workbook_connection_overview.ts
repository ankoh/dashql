import * as React from 'react';

/// Opens the overview of a connection in place of the view of the workbook, the page of the workbook provides it
export const WorkbookConnectionOverviewContext = React.createContext<((connectionId: string) => void) | null>(null);
