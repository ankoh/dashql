import * as React from 'react';
import { useLocation } from 'react-router-dom';

import { useRouteContext, useSelectOpeningWorkbook } from '../router.js';
import { AppLoadingPage } from '../app_loading_page.js';
import { canShowWorkbook } from './app_loading_logic.js';
import { useAppConfig, useAppConfigError } from '../../config/app_config.js';
import { useOptionalRuntime, useWorkbook } from '@akohn/dashql-react/hooks';
import { useHyperLinkTabState } from '../../connections/hyper/hyper_link.js';
import { isAppStateRestored, useAppSetup } from './app_setup.js';
import { AppSetupConfirmationProvider } from './app_setup_confirmation.js';
import { useSharedWorkbookImport } from './shared_workbook_import.js';
import { cloudLinkParameter, useCloudSetupGate } from './cloud_setup_gate.js';
import { useHyperLinks } from '../hyper_links.js';
import { useGreeterOfGoneWorkbook } from '../../workbook/workbook_creation.js';
import { recordAppSetup } from '../../telemetry/app_telemetry.js';

export const AppLoader: React.FC<React.PropsWithChildren> = (props: React.PropsWithChildren) => {
    const config = useAppConfig();
    const configError = useAppConfigError();
    const routeContext = useRouteContext();
    const runtime = useOptionalRuntime();
    // The runtime sets up the connections of the opened workbook that need nothing of the user: the embedded Hyper, and
    // the Hyper of a link once the tab holds its token. It considers every connection once (`open_setup` of the runtime
    // crate), once the config is loaded.
    const configLoaded = config != null;
    const openedWorkbook = useWorkbook(routeContext.workbookId ?? null);
    const openedWorkbookId = openedWorkbook?.workbookId ?? null;
    const openedConnections = openedWorkbook?.connectionIds.join(' ') ?? null;
    const hyperLinks = useHyperLinkTabState();
    React.useEffect(() => {
        if (runtime == null || !configLoaded || openedWorkbookId == null) return;
        runtime.setUpOpenedWorkbook(openedWorkbookId);
    }, [runtime, configLoaded, openedWorkbookId, openedConnections, hyperLinks]);

    // The import of a workbook that the app was started with, the setup then doesn't open another one
    const initialImport = React.useRef<Promise<boolean> | null>(null);
    const setup = useAppSetup(initialImport);
    const restored = isAppStateRestored(setup.phase);
    const opened = setup.phase === 'opened';
    const sharedWorkbookCard = useSharedWorkbookImport(restored, opened, initialImport);
    // The path of the route and the document query, HashRouter keeps the query out of its location. Read at the start,
    // the setup navigates away from the path of a published workbook that the cloud setup opens.
    const location = useLocation();
    const [cloudLink] = React.useState(() => ({ path: location.pathname, parameter: cloudLinkParameter(globalThis.location.search) }));
    const cloudSetupPage = useCloudSetupGate(restored, cloudLink);
    useHyperLinks(opened);
    // The telemetry events of the setup, once it opened a workbook
    React.useEffect(() => {
        if (opened && runtime != null) recordAppSetup(runtime);
    }, [opened, runtime]);
    // Did the user confirm the finished setup? An app that pauses after its setup waits for it.
    const [confirmed, setConfirmed] = React.useState(false);
    const confirmFinishedSetup = React.useCallback(() => setConfirmed(true), []);

    useSelectOpeningWorkbook();
    useGreeterOfGoneWorkbook(opened);

    if (sharedWorkbookCard != null) {
        return sharedWorkbookCard;
    }

    // Setup done and workbook selected? Show main interface
    const pauseAfterSetup = config?.settings?.pauseAfterAppSetup ?? false;
    if (canShowWorkbook({ phase: setup.phase, confirmed, pauseAfterSetup }, routeContext.workbookId)) {
        // The cloud setup shows before the workbench, at the start of the app with a cloud link and when the app asks for it
        return (
            <AppSetupConfirmationProvider value={setConfirmed}>
                {cloudSetupPage ?? props.children}
            </AppSetupConfirmationProvider>
        );
    } else {
        // Otherwise show the app loading page
        return <AppLoadingPage
            pauseAfterSetup={pauseAfterSetup}
            progress={setup.progress}
            embeddedDatabaseStatus={setup.embeddedDatabaseStatus}
            error={configError ?? setup.error}
            onContinue={opened ? confirmFinishedSetup : undefined}
        />;
    }
};
