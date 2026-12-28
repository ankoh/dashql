import * as React from 'react';

/// The overview of a connection that takes the place of the views of a workbook
export interface ConnectionOverview {
    /// The workbook whose views the overview covers, another workbook closes it
    workbookId: string;
    connectionId: string;
}

type ConnectionOverviewState = [ConnectionOverview | null, (overview: ConnectionOverview | null) => void];

const ConnectionOverviewContext = React.createContext<ConnectionOverviewState | null>(null);

/// Holds the open overview above the page and the stripe, so that the overlay of the connections in the stripe opens the
/// overview of a connection in place of the views of the workbook
export function ConnectionOverviewProvider(props: { children: React.ReactNode }): React.ReactElement {
    const [overview, setOverview] = React.useState<ConnectionOverview | null>(null);
    const value = React.useMemo<ConnectionOverviewState>(() => [overview, setOverview], [overview]);
    return <ConnectionOverviewContext.Provider value={value}>{props.children}</ConnectionOverviewContext.Provider>;
}

/// The open overview and its setter, of the provider above the page and the stripe
export function useConnectionOverview(): ConnectionOverviewState {
    const state = React.useContext(ConnectionOverviewContext);
    if (state == null) throw new Error('the overview of a connection needs a ConnectionOverviewProvider');
    return state;
}

/// Open the overview of a connection in place of the views of a workbook, nothing without a workbook
export function useOpenConnectionOverview(workbookId: string | null): (connectionId: string) => void {
    const [, setOverview] = useConnectionOverview();
    return React.useCallback((connectionId: string) => {
        if (workbookId != null) setOverview({ workbookId, connectionId });
    }, [workbookId, setOverview]);
}
