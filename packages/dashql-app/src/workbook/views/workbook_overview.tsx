import * as React from 'react';

/// The overview of a connection or of a cloud that takes the place of the views of a workbook
export interface WorkbookOverview {
    /// The workbook whose views the overview covers, another workbook closes it
    workbookId: string;
    kind: 'connection' | 'cloud';
    connectionId: string;
}

type WorkbookOverviewState = [WorkbookOverview | null, (overview: WorkbookOverview | null) => void];

const WorkbookOverviewContext = React.createContext<WorkbookOverviewState | null>(null);

/// Holds the open overview above the page and the stripe, so that the overlay of the connections in the stripe opens the
/// overview of a connection in place of the views of the workbook
export function WorkbookOverviewProvider(props: { children: React.ReactNode }): React.ReactElement {
    const [overview, setOverview] = React.useState<WorkbookOverview | null>(null);
    const value = React.useMemo<WorkbookOverviewState>(() => [overview, setOverview], [overview]);
    return <WorkbookOverviewContext.Provider value={value}>{props.children}</WorkbookOverviewContext.Provider>;
}

/// The open overview and its setter, of the provider above the page and the stripe
export function useWorkbookOverview(): WorkbookOverviewState {
    const state = React.useContext(WorkbookOverviewContext);
    if (state == null) throw new Error('the overview of a workbook needs a WorkbookOverviewProvider');
    return state;
}

/// Open the overview of a connection in place of the views of a workbook, nothing without a workbook
export function useOpenConnectionOverview(workbookId: string | null): (connectionId: string) => void {
    const [, setOverview] = useWorkbookOverview();
    return React.useCallback((connectionId: string) => {
        if (workbookId != null) setOverview({ workbookId, kind: 'connection', connectionId });
    }, [workbookId, setOverview]);
}
