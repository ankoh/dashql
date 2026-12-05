import * as React from 'react';
import { MemoryRouter, useLocation, type Location } from 'react-router-dom';

import type { Runtime } from '@akohn/dashql/runtime';
import type { StorageBackend } from '@akohn/dashql/platform/storage/storage_backend';
import { useRuntime, useWorkbook } from '@akohn/dashql-react/hooks';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { LoggerProvider } from '../../host/logger_provider.js';
import { StorageProvider } from '../../storage/storage_provider.js';
import { TestRuntime } from '../../tests/test_runtime.js';
import { WorkbookViewModeProvider } from '../workbook_view_mode.js';
import { WorkbookImportProvider } from '../persistence/workbook_import_provider.js';
import { WorkbookConnectionsPanel } from '../connections/workbook_connections_overlay.js';
import { WorkbookWorkbenchSidebar } from './workbook_workbench_sidebar.js';

type SidebarProps = Omit<React.ComponentProps<typeof WorkbookWorkbenchSidebar>, 'workbookScripts'>;

/// The sidebar of a test in the providers of the app: the runtime of the app on a storage of the test, a router at the
/// root, the view mode and the imports of workbooks. The test seeds the runtime before the sidebar shows.
export class SidebarTestApp {
    /// The root of the test
    readonly root = createTestRoot();
    /// The runtime, set by the first render
    runtime!: Runtime;
    /// The location of the router, set by every render
    location!: Location;
    /// A state of the test that it changes in a transition
    transitions = 0;
    setTransitions!: (next: number) => void;

    constructor(private readonly backend: StorageBackend) { }

    /// Render what is pending, e.g. a navigation. The router navigates in a transition, React renders the pending
    /// transitions together: once a transition of the test commits, a navigation that was pending before it has too.
    async settle(): Promise<void> {
        const next = this.transitions + 1;
        act(() => React.startTransition(() => this.setTransitions(next)));
        await waitForRender(() => {
            if (this.transitions !== next) throw new Error('the transition of the test is pending');
        });
    }

    /// Show the sidebar on the workbook of the page, or only the providers without a workbook
    render(workbookId: string | null, props: SidebarProps = {}): void {
        this.root.render(
            <LoggerProvider>
                <MemoryRouter>
                    <StorageProvider backend={this.backend}>
                        <TestRuntime>
                            <WorkbookViewModeProvider>
                                <WorkbookImportProvider>
                                    <Capture app={this} />
                                    {workbookId != null && <Sidebar workbookId={workbookId} {...props} />}
                                </WorkbookImportProvider>
                            </WorkbookViewModeProvider>
                        </TestRuntime>
                    </StorageProvider>
                </MemoryRouter>
            </LoggerProvider>,
        );
    }

    unmount(): void {
        this.root.unmount();
    }
}

/// Hold the runtime and the location of a render
function Capture(props: { app: SidebarTestApp }) {
    props.app.runtime = useRuntime();
    props.app.location = useLocation();
    [props.app.transitions, props.app.setTransitions] = React.useState(0);
    return null;
}

/// The sidebar on the view of the workbook that the page shows, and the panel of the connections that the bar of the
/// workbook opens
function Sidebar(props: SidebarProps & { workbookId: string }) {
    const { workbookId, ...rest } = props;
    const workbook = useWorkbook(workbookId);
    if (workbook == null) return null;
    return (
        <>
            <WorkbookWorkbenchSidebar workbookScripts={workbook} {...rest} />
            {/* The virtualized rows of the connections need a height, the overlay gives them one */}
            <div style={{ display: 'flex', height: 400 }}>
                <WorkbookConnectionsPanel
                    workbookScripts={workbook}
                    openOverviewId={rest.openOverviewId ?? null}
                    onOpenOverview={connectionId => rest.onOpenOverview?.(connectionId)}
                />
            </div>
        </>
    );
}
