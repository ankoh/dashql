import * as React from 'react';
import { isNativeHost } from '@akohn/dashql-react/dom/app_host';
import type * as core from '@akohn/dashql';

import { createRuntime, type QueryCommands, type Runtime } from '@akohn/dashql/runtime';
import { createRuntimeArchives } from '@akohn/dashql/runtime/workbook_archives';
import type { HttpClient } from '@akohn/dashql/platform/http_client';
import { FRAME_UPDATE_SCHEDULER } from '@akohn/dashql/runtime/store/update_scheduler';

import { AppOAuthFlow } from '../oauth/app_oauth_flow.js';
import { RuntimeContextProvider } from '@akohn/dashql-react/hooks';
import { flushRuntimeStorage, usePageRuntime } from '@akohn/dashql-react/platform/page_runtime';
import { mockSalesforceHttp, mockSalesforceOAuthFlow } from '@akohn/dashql/platform/connections/salesforce/salesforce_api_client_mock';
import { createChannelConnector, type ChannelClients } from '../connections/hyper/hyper_connection_setup.js';
import { NativeHyperDatabaseClient } from '../connections/hyper/native_hyperdb_grpc_client.js';
import { useEmbeddedDatabaseSetup } from './embedded_database_provider.js';
import { usePlatformEventListener } from './events/event_listener_provider.js';
import { useHttpClient } from './http/http_client_provider.js';
import { useLogger } from './logger_provider.js';
import { useWorkbookResults } from '../storage/workbook_results_provider.js';
import { useStorageReader } from '../storage/storage_provider.js';
import { useAppHandOver } from './app_hand_over.js';
import { useDashQLCore } from './core_provider.js';
import { useAppConfig } from '../config/app_config.js';
import { useAppTelemetry, useAppTelemetryEvents } from '../telemetry/app_telemetry.js';

const NO_HTTP: HttpClient = {
    fetch: () => Promise.reject(new Error('the app has no http client')),
};

interface Props {
    /// The core of the runtime, by default the one of the DashQLCoreProvider above
    core?: core.DashQL;
    /// Run the catalog loader, true by default. The tests of components stop it.
    catalogLoader?: boolean;
    /// Stand in for the query commands of the runtime, e.g. in a test of components. The runtime keeps the object it
    /// got first and reads its commands when it calls them.
    queryCommands?: Partial<QueryCommands>;
    /// What shows until the core is there
    loading?: React.ReactNode;
    children?: React.ReactNode;
}

/// The runtime of DashQL (packages/dashql/src/runtime/runtime.ts) over the platform of the app: the storage, the http
/// client, the core, the embedded database and the telemetry of the providers above it. The provider creates it once the
/// core and the telemetry are there and shows `loading` until then. The hooks of `@akohn/dashql-react/hooks` read from it.
export function RuntimeProvider(props: Props) {
    const provided = useDashQLCore();
    const core = props.core ?? provided;
    const telemetry = useAppTelemetry();
    if (core == null || !telemetry.ready) return <>{props.loading ?? null}</>;
    return <AppRuntime core={core} telemetry={telemetry.telemetry} catalogLoader={props.catalogLoader} queryCommands={props.queryCommands}>{props.children}</AppRuntime>;
}

/// The runtime over the providers of the app, it lives as long as the component
function AppRuntime(props: { core: core.DashQL; telemetry: core.RuntimeTelemetry | null; catalogLoader?: boolean; queryCommands?: Partial<QueryCommands>; children?: React.ReactNode }) {
    const logger = useLogger();
    const storage = useStorageReader();
    const http = useHttpClient();
    const results = useWorkbookResults();
    const appEvents = usePlatformEventListener();
    // The platform owns what it passes to the runtime for the lifetime of the runtime. The parts that the providers
    // above set up later or change with the settings are read when the runtime asks: the mock of Salesforce that the
    // config may choose and the embedded database.
    const salesforceMock = useAppConfig()?.connectors?.salesforce?.mock;
    const latest = {
        // The requests of Salesforce are answered from the config, the OAuth flow returns at once
        salesforceMock: salesforceMock?.enabled ? salesforceMock : null,
        setupEmbeddedDatabase: useEmbeddedDatabaseSetup(),
    };
    const ref = React.useRef(latest);
    ref.current = latest;

    const runtime = usePageRuntime(() => {
        // A host with a native proxy speaks Hyper over gRPC through it, the runtime speaks Hyper over HTTP itself
        const grpcClient = isNativeHost() ? new NativeHyperDatabaseClient(logger) : null;
        const setupEmbeddedDatabase = async (context: string) => {
            const setup = ref.current.setupEmbeddedDatabase;
            if (setup == null) throw new Error('The app has no embedded database');
            return await setup(context);
        };
        const clients = (): ChannelClients => ({ grpcClient, setupEmbeddedDatabase });
        return createRuntime({
            logger,
            core: props.core,
            storage: storage.backend,
            http: mockSalesforceHttp(() => ref.current.salesforceMock, http ?? NO_HTTP),
            scheduler: FRAME_UPDATE_SCHEDULER,
            oauthFlow: mockSalesforceOAuthFlow(() => ref.current.salesforceMock, new AppOAuthFlow(appEvents, isNativeHost())),
            channels: createChannelConnector(clients),
            // The embedded database starts once the settings loaded, the runtime waits for it
            computeDatabase: ref.current.setupEmbeddedDatabase == null ? null : () => setupEmbeddedDatabase('compute'),
            results,
            archives: handles => createRuntimeArchives(handles, setupEmbeddedDatabase),
            catalogLoader: props.catalogLoader,
            queryCommands: props.queryCommands,
            telemetry: props.telemetry,
        });
    });
    return <AppRuntimeServices runtime={runtime}>{props.children}</AppRuntimeServices>;
}

/// What the app does with its runtime besides a page: the flush before the desktop app closes a window and the handover
/// to another tab
function AppRuntimeServices(props: { runtime: Runtime; children?: React.ReactNode }) {
    const { runtime } = props;

    // The desktop app asks for the writes before it closes a window and waits for them
    React.useEffect(() => globalThis.dashqlHost?.onFlush(async () => {
        await Promise.all([flushRuntimeStorage(runtime, true), runtime.telemetry.flush()]);
    }), [runtime]);

    // The start of the instance and the time the page is visible
    useAppTelemetryEvents(runtime);

    // Another tab takes over the app, the pending writes finish first and nothing is written after
    useAppHandOver(async () => {
        await runtime.storage.handOver();
    });

    return (
        <RuntimeContextProvider value={runtime}>
            <>{props.children}</>
        </RuntimeContextProvider>
    );
}
