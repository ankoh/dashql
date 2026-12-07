import * as core from '../core/index.js';
import * as flatbuffers from 'flatbuffers';
import * as arrow from 'apache-arrow';
import type * as connection from '@akohn/dashql-jsonschema/connection.js';

import { clientContextJson, createComputePlatform } from './compute_platform.js';
import { ComputeDatabase, type ComputeDatabaseProvider } from './compute_database.js';
import type { EmbeddedClientContext } from '../platform/embedded_database.js';
import type { HttpClient } from '../platform/http_client.js';
import { stringifyError, type Logger } from '../platform/logger/logger.js';
import { createTrace } from '../platform/logger/trace_context.js';
import { HandleTable } from './store/handles.js';
import { RuntimeStore } from './store/runtime_store.js';
import { createRuntimeTables, isArrowTable, type PlatformTables } from './store/runtime_tables.js';
import type { UpdateScheduler } from './store/update_scheduler.js';
import { QueryChannels } from './query/query_channels.js';
import { createQueryProjection } from './query/query_projection.js';
import type { WorkbookResultFiles } from '../platform/workbook/workbook_result_files.js';
import { createProgressLayoutConfig } from '../platform/query/profile_layout_config.js';
import type { CancelQuery, QueryExecutionArgs, QueryExecutor, WatchQueryProfile } from '../platform/connections/query_execution_args.js';
import { createConnectionAction, type ConnectionState, type NewConnection } from '../platform/connections/connection_state.js';
import type { ConnectionParams } from '../platform/connections/connection_params.js';
import type { OAuthFlow } from '../platform/oauth_flow.js';
import { PlatformRequests } from './platform_requests.js';
import { createRuntimeStorage, StorageCommands } from './runtime_storage.js';
import { TelemetryCommands } from './runtime_telemetry.js';
import type { StorageBackend } from '../platform/storage/storage_backend.js';
import { ScriptProjection, WORKBOOK_PROJECTION, WorkbookDerivedProjection } from './workbook_projection.js';
import type { ScriptData, WorkbookScripts } from '../platform/workbook/workbook_scripts.js';
import { createRunMounts } from './run_mounts.js';
import { AttachmentMounts } from '../platform/workbook/attachment_mounts.js';
import { ResultPins } from './query/result_pins.js';
import { scriptRunEvent, workbookRunError, type ScriptRunEvent } from '../platform/workbook/workbook_execution.js';
import { emptyWorkbookTables, WORKBOOK_TABLE_NAMES, type WorkbookTables } from '../platform/storage/workbook_tables.js';

const LOG_CTX = 'runtime';

/// A window of the rows that the grid of a result shows
export interface ResultRowWindow {
    /// The position of the first row of the window among the rows that show, from 0
    offset: number;
    /// The rows that show in all
    rows: number;
    /// The rows of the window: the fields of the result and its row numbers
    table: arrow.Table;
}

export type { ComputeDatabaseProvider };

/// The query commands of the runtime that a test of components replaces
export interface QueryCommands {
    execute: QueryExecutor;
    cancel: CancelQuery;
    watchProfile: WatchQueryProfile;
}

/// What a platform passes to `createRuntime`: the browser, the desktop app, Node or a test. The platform creates the
/// runtime once its core is there, and owns what it passes for the lifetime of the runtime. Every member but the logger,
/// the scheduler and the core is optional, a runtime without storage keeps nothing and one without HTTP sends no
/// requests. The runtime builds the platform object of the module (`core.RuntimePlatform`) from it.
export interface RuntimeOptions {
    logger: Logger;
    /// When the store takes the changes of the runtime
    scheduler: UpdateScheduler;
    /// The core of the runtime
    core: core.DashQL;
    /// Where the workbooks and connections are kept
    storage?: StorageBackend | null;
    /// The HTTP client, the query executor and the setups send their requests with it
    http?: HttpClient | null;
    /// How connectors authorize
    oauthFlow?: OAuthFlow | null;
    /// Connects the channels of the setups besides Trino, e.g. the embedded Hyper
    channels?: ChannelConnector | null;
    /// The database of the computations, the runs and the stored results. The runtime asks for it when a task, a run or
    /// a stored result first needs it and waits until the platform set it up.
    computeDatabase?: ComputeDatabaseProvider | null;
    /// The stored results of the scripts of the workbooks (docs/design/workbook_results.md), null without
    results?: WorkbookResultFiles | null;
    /// The `.dashql` archives over the handle table of the runtime, e.g. `createRuntimeArchives` of
    /// `workbook_archives.ts`. Without, the runtime imports and exports no archives.
    archives?: RuntimeArchivesFactory | null;
    /// Run the catalog loader, true by default. Most tests don't describe their connections.
    catalogLoader?: boolean;
    /// Stand in for the query commands of the runtime (`execute`, `cancel`, `watchProfile`), e.g. in a test of
    /// components. The services of the runtime keep the query executor of the module.
    queryCommands?: Partial<QueryCommands> | null;
    /// The timings and limits of the runtime, the defaults of DashQL for what it leaves out
    settings?: core.RuntimeSettings | null;
    /// The clock that the runtime waits with, the one of the event loop by default. A test passes a clock whose waits it
    /// can end.
    clock?: core.RuntimePlatform['clock'] | null;
    /// The anonymous telemetry events of the instance and the file they go to (docs/wip/telemetry.md), e.g.
    /// `createRuntimeTelemetry` of `platform/telemetry/telemetry_folder.ts`. Without, the runtime records none.
    telemetry?: core.RuntimeTelemetry | null;
}

/// Creates the `.dashql` archives of a platform over the handle table of the runtime
export type RuntimeArchivesFactory = (handles: HandleTable) => core.RuntimeArchives;

/// The outcome of a dispatch right away, and `settled`, which resolves once the store took its changes
export type Settled = core.DispatchOutcome & { settled: Promise<void> };

/// The source of an import: a `.dashql` archive, a workbook folder, the files of a workbook folder that the user picked,
/// or the workbook tables of a cloud
export type ImportSource =
    | { archive: Blob }
    | { folder: core.RuntimeImportFolder }
    | { pickedFolder: core.RuntimePickedFile[] }
    | { tables: { rows: Record<string, Uint8Array>; data: { tableName: string; file: Blob | Uint8Array; crc32?: number | null }[]; errorPrefix?: string } };

/// The options of an export of a workbook, without its format
export type ExportOptions = Omit<core.ExportOptions, 'format' | 'linkBase'>;

/// Connects the channels of the host that the setups ask for: the embedded Hyper and Hyper over gRPC. The runtime speaks
/// Trino, Hyper over HTTP and the Hyper of Salesforce itself. Node connects the embedded Hyper.
export interface ChannelConnector {
    /// Connect a channel of a setup of a connection, the object that the handle table keeps
    connect(connectionId: string, request: core.RuntimeChannelRequest): Promise<unknown>;
    /// The token of the link to a Hyper that the page holds, null without
    hyperLinkToken?(connectionId: string): string | null;
}

/// What a login of Salesforce takes besides its params and options
export interface SalesforceLogin {
    /// The flow of this login, e.g. with a window that the click of the user opened. The flow of the runtime without.
    oauthFlow?: OAuthFlow | null;
    /// Hears the names of the steps of the login, e.g. `REQUESTING_CORE_AUTH_TOKEN`. The tokens are in the outcome of the
    /// login, never in a step.
    onStep?: (step: string) => void;
}

/// The options of the analysis of a result
export interface AnalyzeTableOptions {
    /// The connection that ran the query of the result, its query history lists the queries of the computation
    connectionId?: string | null;
    /// The client context of the queries of a result without a connection, e.g. of the connection overview
    clientContext?: EmbeddedClientContext | null;
    /// Compute the summaries of the columns, false for a table that shows no column plots
    columnAggregates?: boolean;
    /// Order the rows before the analysis settles, e.g. like the result that the result replaces
    ordering?: core.ComputationOrderBy[];
}

/// What hears a run of a workbook
export interface RunWorkbookListener {
    /// Something happened to a script of the run, by its file name
    onScript?: (file: string, event: ScriptRunEvent) => void;
    /// Set up a connection that statements run on before the first statement, e.g. with the credentials of the command
    /// line tool. The scripts of a connection whose setup rejects are skipped. A run with it takes every connection of
    /// the workbook and needs no compute database.
    prepareConnection?: (connectionId: string) => Promise<void>;
}

/// How a run ended: the outcome of the runtime, and what the platform failed with
export interface RunResult {
    outcome: core.RunOutcome;
    /// The error of a failed run: what the platform failed with, a plan error, the cancellation or the error of a failed
    /// statement
    error: unknown;
}

/// The error of a run that failed, null for a run that succeeded or didn't start
function runError(outcome: core.RunOutcome, value: unknown): unknown {
    return outcome.failure == null ? null : workbookRunError(outcome.failure, value);
}

/// Create the runtime of a platform once its core is there. The app creates it in its RuntimeProvider, the shell of
/// Hyper one without storage, the package in Node and the tests their own.
export function createRuntime(options: RuntimeOptions): Runtime {
    return new Runtime(options);
}

/// The error of a command of a runtime that was destroyed
function destroyedError(): Error {
    return new Error('the runtime was destroyed');
}

/// The runtime of DashQL (docs/design/dashql_runtime.md): the `Runtime` class of the core module with its platform
/// object, and the store that the app reads its views from. The one object that the app and the package in Node hold.
///
/// The module holds the state and the services: the computations, the connections with the histories of their queries,
/// the query executor with the description of its queries and the stored results of the scripts, the setups of the
/// connections, the catalog loader, the workbooks with their scripts, the runs of the workbooks, the storage writer,
/// the restore, the imports and the exports. This class is the platform object of the
/// module (the clock, the log, the handle table, the Arrow tables by handle, fetch, the channels of the host, the stored
/// results, the compute database, the OAuth flows, the storage, the files of the
/// runs, the archives), the store, and typed commands where a caller needs more than the module returns: the flush of
/// the store after a command, handles for the objects that cross. The app reads views through the store and calls the
/// module directly (`module`) for everything else.
///
/// Once `destroy` started, the commands refuse: a command that returns a promise rejects, `dispatch` fails, a command
/// without a result does nothing. The reads return null once the module is freed.
export class Runtime {
    /// The handle table of the platform: the Arrow tables, the channels, the records of the queries of the host, the
    /// lifetimes of the computations
    readonly handles = new HandleTable();
    /// The views of the runtime
    readonly store: RuntimeStore;
    /// The commands of the storage writer of the runtime
    readonly storage: StorageCommands;
    /// The commands of the telemetry events of the instance
    readonly telemetry: TelemetryCommands;
    /// The compute database of the platform: the computations, the runs and the stored results wait for it, the app
    /// reads whether it is ready
    readonly computeDatabase: ComputeDatabase;
    /// What the platform passed to the runtime
    readonly options: RuntimeOptions;
    readonly logger: Logger;
    /// The core of the runtime
    readonly core: core.DashQL;
    /// The runtime of the module. The app reads its views through the store and calls the commands of this class, the
    /// tests reach the module for what the app doesn't need.
    readonly module: core.Runtime;
    private readonly tables: PlatformTables;
    private readonly queries: QueryChannels;
    /// The files of the stored results that the runtime keeps
    private readonly pins = new ResultPins();
    /// The mounts of the attachments of the workbooks of the runtime in the compute database, removed when the runtime
    /// is destroyed
    readonly attachmentMounts = new AttachmentMounts();
    /// The catalogs of the connections by the identity of the catalog (`catalogId` of the view of a connection), one
    /// handle each that reads only. A catalog leaves the map with its connection; the handle is never destroyed, a
    /// component may still hold it, the finalizer of the module frees it once it is unreachable.
    private readonly catalogs = new Map<number, core.DashQLCatalog>();
    /// The fetches and the OAuth flows of the runtime
    private readonly requests: PlatformRequests;
    /// The projection of the scripts of the workbooks, with the session handles of the scripts
    private readonly scriptProjection: ScriptProjection;
    /// Did `destroy` start? The commands refuse from then on.
    private stopping = false;
    /// Was the module freed? The reads return null from then on.
    private freed = false;
    private destroying: Promise<void> | null = null;

    constructor(options: RuntimeOptions) {
        this.options = options;
        this.logger = options.logger;
        this.core = options.core;
        this.store = new RuntimeStore(this.handles, options.scheduler, message => this.logger.error(message, {}, LOG_CTX));
        this.storage = new StorageCommands(this);
        this.telemetry = new TelemetryCommands(this);
        this.computeDatabase = new ComputeDatabase(options.computeDatabase ?? null);
        this.requests = new PlatformRequests(options);
        this.tables = createRuntimeTables(this.handles);
        const database = this.computeDatabase.available ? () => this.computeDatabase.get() : null;
        this.queries = new QueryChannels({ logger: this.logger, handles: this.handles, tables: this.tables, computeDatabase: database, results: options.results ?? null, pins: this.pins });
        this.module = this.core.createRuntime(this.modulePlatform(database));
        // The progress shows the plan in short panels, it grows left-to-right
        this.module.setProgressLayout(createProgressLayoutConfig());
        this.module.runCatalogLoader(options.catalogLoader !== false);
        this.scriptProjection = new ScriptProjection(this.core, this.module);
        this.store.attach(this.module, {
            query: createQueryProjection(this.core, this.module),
            script: this.scriptProjection,
            workbook: WORKBOOK_PROJECTION,
            workbookDerived: new WorkbookDerivedProjection(),
        });
        // A catalog leaves the map with the catalog of its connection, a holder keeps its handle
        this.store.subscribeKind('connection', () => {
            const live = new Set([...this.store.all('connection').values()].map(connection => connection.catalogId));
            for (const catalogId of [...this.catalogs.keys()]) {
                if (!live.has(catalogId)) this.catalogs.delete(catalogId);
            }
        });
    }

    /// The module while the runtime lives, a command of a destroyed runtime fails
    private live(): core.Runtime {
        if (this.stopping) throw destroyedError();
        return this.module;
    }

    /// The platform object that the runtime of the module calls
    private modulePlatform(database: ComputeDatabaseProvider | null): core.RuntimePlatform {
        const logger = this.logger;
        const platform = this.options;
        return {
            clock: platform.clock ?? {
                now: () => Date.now(),
                sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
            },
            log: (level, message, details, target) => logger[level](message, Object.fromEntries(details), target ?? LOG_CTX),
            newTrace: traceId => createTrace(traceId),
            handles: this.handles,
            tables: this.tables,
            compute: database == null ? null : createComputePlatform(database),
            http: this.requests.http(),
            channels: {
                ...this.queries.channels,
                connect: async (setupId, request) => {
                    // The runtime speaks the other channels itself, it never asks the platform for them
                    if (platform.channels == null) throw new Error(`The platform connects no ${request.type} channels`);
                    return this.handles.register(await platform.channels.connect(setupId, request));
                },
                hyperLinkToken: connectionId => platform.channels?.hyperLinkToken?.(connectionId) ?? null,
            },
            results: this.queries.results,
            mounts: database == null ? null : createRunMounts(database, this.handles, this.attachmentMounts),
            crypto: {
                randomUuid: () => crypto.randomUUID(),
            },
            oauth: this.requests.oauth(),
            storage: platform.storage == null ? null : createRuntimeStorage(platform.storage, this.attachmentMounts),
            archives: platform.archives?.(this.handles) ?? null,
            changed: urgent => this.store.changed(urgent),
            settings: platform.settings ?? undefined,
            telemetry: platform.telemetry ?? null,
        };
    }

    /// Wait for a command of the module and take its changes, the views are in the store once it settled
    private async settled<T>(command: Promise<T>): Promise<T> {
        try {
            return await command;
        } finally {
            this.store.flush();
        }
    }

    /// Apply an action to a slice, one of the actions of its target (`ActionOf`). It applies at once and the outcome
    /// says so, the views follow with the next flush: `settled` resolves once the store took the changes, so a read
    /// after it sees them unless a task held the slice. The runtime logs a refused action. Never throws: the runtime
    /// refuses an action that it can't read, and a destroyed runtime refuses every action.
    dispatch<T extends core.Target>(target: T, action: core.ActionOf<T>): Settled {
        if (this.stopping) return { ok: false, changed: false, error: destroyedError().message, id: null, settled: Promise.resolve() };
        const outcome = core.perfMarks.measure('runtime:dispatch', () => this.module.dispatch(target, action), action.kind);
        return { ...outcome, settled: this.store.afterFlush() };
    }

    /// Cancel what runs for a script of a workbook: the run that holds the workbook, also one of a single script, the
    /// latest query of the script without one. Resolves once a cancelled query ended.
    async cancelScript(workbookId: string, scriptKey: number): Promise<void> {
        if (this.stopping) return;
        await this.module.cancelScript(workbookId, scriptKey);
    }

    // The computations

    /// Analyze a result as the computation of a table: its statistics, the system columns that the filters use, the
    /// summaries of its columns and the ordering of the options. Settles once the analysis is done and its views are
    /// in the store, fails with the error of a failed task. A result without columns has nothing to analyze.
    async analyzeTable(tableId: number, table: arrow.Table, options: AnalyzeTableOptions = {}): Promise<void> {
        const module = this.live();
        // The handle is the runtime's from the call on, a call that fails releases it
        const handle = this.handles.register(table);
        const analysis = module.analyzeTable(tableId, handle, {
            connectionId: options.connectionId ?? undefined,
            clientContext: clientContextJson(options.clientContext) ?? undefined,
            columnAggregates: options.columnAggregates,
            ordering: options.ordering,
        });
        await this.settled(analysis);
    }

    /// Rows of an analyzed result from `offset`, at most `limit`, in the order of the result and without the columns of
    /// its computation, as an Arrow IPC stream, e.g. the first rows for the table of a terminal. The filters, the
    /// searches and the ordering of the grid don't apply. With `rowNumbers` the row numbers of the rows follow the
    /// fields, e.g. for a chart whose cross filters select rows by them. The rows come from the data frame of the
    /// computation, the result itself doesn't pass through the module. Fails for a result without a computation.
    async previewResult(tableId: number, offset: number, limit: number, rowNumbers: boolean): Promise<Uint8Array> {
        return await this.live().previewResult(tableId, offset, limit, rowNumbers);
    }

    /// Write all rows of an analyzed result into a Parquet file at a path of the compute database, e.g. a folder that is
    /// mounted for a download, in the order of the result and without the columns of its computation. Hyper copies the
    /// rows from the data frame of the computation, they don't pass through JavaScript. Fails for a result without a
    /// computation.
    async exportResultParquet(tableId: number, path: string): Promise<void> {
        await this.live().exportResultParquet(tableId, path);
    }

    /// A window of the rows that the grid of an analyzed result shows: the rows that pass its filters and its data
    /// search in the order of its ordering, from `offset`, at most `limit`, with the fields of the result and its row
    /// numbers, and the count of the rows that show. The core reads them from the data frame of the computation
    /// (docs/wip/result_windows.md). Fails for a result without a computation.
    async readResultRows(tableId: number, offset: number, limit: number): Promise<ResultRowWindow> {
        const { rows, ipc } = await this.live().readResultRows(tableId, offset, limit);
        return { offset, rows, table: arrow.tableFromIPC(ipc) };
    }

    /// An Arrow table of the handle table, undefined for none
    table(handle: number | null | undefined): arrow.Table | undefined {
        const table = this.handles.get(handle);
        return isArrowTable(table) ? table : undefined;
    }

    // The connections

    /// Create a connection with an empty catalog, returns its view. An active connection is written into the app
    /// manifest right away.
    createConnection(connection: NewConnection, connectionId?: string): ConnectionState {
        const outcome = this.dispatch('app', createConnectionAction(connection, connectionId));
        if (!outcome.ok || typeof outcome.id !== 'string') throw new Error(outcome.error ?? 'the connection was not created');
        // The list shows the connection right away
        this.store.flush();
        const created = this.connection(outcome.id);
        if (created == null) throw new Error(`the connection ${outcome.id} was not created`);
        return created;
    }

    /// A connection as the runtime holds it now, not as the store saw it at the last flush, e.g. for a service that
    /// reads it right after an action. A connection that a task holds reads as the store saw it.
    connection(connectionId: string): ConnectionState | null {
        if (this.freed) return null;
        const view = this.module.views('connection', [connectionId])[0] ?? null;
        return (view === 'busy' ? this.store.get('connection', connectionId) : view) as ConnectionState | null;
    }

    /// A new id from the counter of the queries, e.g. the first query that a view of a history shows. Throws once the
    /// runtime was destroyed.
    allocateId(): number {
        return this.live().allocateId();
    }

    /// The SQL text of the relations of the catalog of a connection, null without one
    catalogRelationsFile(connectionId: string): string | null {
        if (this.stopping) return null;
        return this.module.catalogRelationsFile(connectionId) ?? null;
    }

    /// Follow a Hyper link: its target, the question to ask before the app uses it and the connection it binds to, the
    /// connection of the recent link of the tab first. Null unless the endpoint and the token are a target.
    bindHyperLink(endpoint: string, token: string, recentConnectionId: string | null): core.HyperLinkView | null {
        if (this.stopping) return null;
        return this.module.bindHyperLink(endpoint, token, recentConnectionId ?? undefined);
    }

    /// The secrets of a connection that its settings show on request, null without a connection
    revealConnectionSecrets(connectionId: string): core.ConnectionSecrets | null {
        if (this.stopping) return null;
        return this.module.revealConnectionSecrets(connectionId);
    }

    /// A link to a connection that opens it in the app at `linkBase`, its params without their secrets
    async exportConnection(connectionId: string, options: core.ConnectionLinkOptions): Promise<string> {
        return await this.live().exportConnection(connectionId, options);
    }

    /// The catalog of a connection, shared with the connection and the scripts that analyze with it. One handle per
    /// identity of the catalog (`catalogId` of the view of the connection), a holder keeps it after the connection went.
    /// Null for an unknown connection. A component reads it with `useCatalog`.
    catalog(connectionId: string): core.DashQLCatalog | null {
        if (this.freed) return null;
        const catalogId = this.module.catalogId(connectionId);
        if (catalogId == null) return null;
        let catalog = this.catalogs.get(catalogId) ?? null;
        if (catalog == null) {
            catalog = this.core.runtimeCatalog(this.module, connectionId);
            if (catalog != null) this.catalogs.set(catalogId, catalog);
        }
        return catalog;
    }

    /// The channel of a connection, an object of the handle table
    channel<T>(connection: Pick<ConnectionState, 'details'> | null | undefined): T | null {
        return this.handles.get<T>(connection?.details.channel) ?? null;
    }

    /// Save a connection: the given params, else its draft, else its params. The app manifest first, the copies of
    /// the workbooks that use the connection after; the view of the connection shows the save while it runs.
    async saveConnection(connectionId: string, params?: ConnectionParams): Promise<core.ConnectionSaveOutcome> {
        return await this.settled(this.live().saveConnection(connectionId, params as core.JsonParams | undefined));
    }

    /// Write the copies of the last save of a connection into workbooks again, null without a save that wrote the app
    /// manifest
    async retrySave(connectionId: string, workbookIds: string[]): Promise<core.ConnectionSaveOutcome | null> {
        return await this.settled(this.live().retrySave(connectionId, workbookIds));
    }

    /// Replace connections with a target connection in every workbook: the workbooks move to the target and their files
    /// are written. Resolves with the replaced connections that are dead, no workbook uses them and every workbook file
    /// was written; the caller deletes them. The others stay, a later replacement continues with them. Rejects without
    /// the target.
    async replaceConnections(sourceIds: readonly string[], targetId: string): Promise<string[]> {
        return await this.settled(this.live().replaceConnections([...sourceIds], targetId));
    }

    /// How the workbooks use a connection and whether the user may delete it: ephemeral workbooks and previews of
    /// published workbooks don't count, a workbook keeps the connection if it runs scripts on it, every workbook keeps
    /// the embedded Hyper, which is never deleted. The caller detaches the workbooks whose pending connection it is
    /// before it deletes the connection.
    connectionUsage(connectionId: string): core.ConnectionUsageView {
        return this.live().connectionUsage(connectionId);
    }

    /// The other connections of the authentication of a connection: the same server as the same user, they connect and
    /// disconnect with it and share its login (docs/design/connection_authentication.md). Empty for a connection that
    /// authenticates on its own, e.g. the embedded Hyper, and once the runtime was destroyed: a render reads it.
    connectionsOfAuthentication(connectionId: string): string[] {
        if (this.stopping) return [];
        return this.module.connectionsOfAuthentication(connectionId);
    }

    // The setups

    /// Set up a connection with its connector: the channel of its params or of the params of the options, then the
    /// health check unless the connection is online with its channel. A setup of the connection that runs is cancelled.
    /// Resolves with the outcome once its view is in the store, a failure is in the view of the connection as well.
    async setupConnection(connectionId: string, options: core.SetupOptions = {}): Promise<core.SetupOutcome> {
        return await this.settled(this.live().setupConnection(connectionId, options));
    }

    /// Cancel a setup or a login by its id
    cancelSetup(setupId: string): void {
        if (!this.stopping) this.module.cancelSetup(setupId);
    }

    /// Set up the connections of a workbook that the user opened, unless they are online
    setUpOpenedWorkbook(workbookId: string): void {
        if (!this.stopping) this.module.setUpOpenedWorkbook(workbookId);
    }

    /// Request a refresh of the catalog of a connection, a forced one supersedes a running update
    refreshCatalog(connectionId: string, force: boolean): void {
        if (!this.stopping) this.module.refreshCatalog(connectionId, force);
    }

    /// Lease a connection for a session of the host, e.g. the shell on the embedded Hyper: a later lease takes the
    /// connection over. Returns the lease that `closeSession` takes.
    openSession(connectionId: string): number {
        return this.live().openSession(connectionId);
    }

    /// Close a session of the host: the latest lease of the connection resets it, an earlier one changes nothing
    closeSession(connectionId: string, lease: number): void {
        if (!this.stopping) this.module.closeSession(connectionId, lease);
    }

    /// Resolve once the catalog of a connection settled: no update runs and every relation that statements touched is
    /// answered, or after the timeout (10 s by default). The views are in the store then.
    async settleCatalog(connectionId: string, timeoutMs?: number): Promise<void> {
        await this.settled(this.live().settleCatalog(connectionId, timeoutMs));
    }

    /// Log in to Salesforce with the params of the connector, without a connection, e.g. the login of the shell.
    /// `cancelSetup` of the module with the id stops it. The outcome of a success has the tokens and the user.
    async authenticateSalesforce(setupId: string, params: connection.SalesforceConnectionParams, options: core.SetupOptions, login: SalesforceLogin = {}): Promise<core.SetupOutcome> {
        const module = this.live();
        return await this.requests.withLoginFlow(setupId, login.oauthFlow, () => module.authenticateSalesforce(setupId, params, options, login.onStep ?? null));
    }

    // The queries

    /// Run a query on a connection: it is in the history of the connection right away. Returns its id and its result
    /// table, null for a query without one. `queryCommands` of the options stand in for it.
    execute(connectionId: string, args: QueryExecutionArgs): [number, Promise<arrow.Table | null>] {
        const replaced = this.options.queryCommands?.execute;
        if (replaced != null) return replaced(connectionId, args);
        if (this.stopping) return [0, Promise.reject(destroyedError())];
        return this.queries.execute(this.module, connectionId, args);
    }

    /// Cancel a query, resolves once it ended
    async cancel(queryId: number): Promise<void> {
        const replaced = this.options.queryCommands?.cancel;
        if (replaced != null) return await replaced(queryId);
        if (this.stopping) return;
        await this.module.cancelQuery(queryId);
    }

    /// Show the profile of a running query: the connector then fetches the plan and its statistics (Trino). Returns the
    /// function that stops showing it.
    watchProfile(queryId: number): () => void {
        const replaced = this.options.queryCommands?.watchProfile;
        if (replaced != null) return replaced(queryId);
        if (this.stopping) return () => { };
        this.module.watchProfile(queryId, true);
        let watching = true;
        return () => {
            if (!watching || this.stopping) return;
            watching = false;
            this.module.watchProfile(queryId, false);
        };
    }

    // The workbooks

    /// Show a workbook: the first time it is shown, it runs on the embedded Hyper, and the scripts of the other
    /// connections that show no result yet show their stored ones (docs/design/workbook_results.md)
    showWorkbook(workbookId: string): void {
        if (!this.stopping) this.module.showWorkbook(workbookId);
    }

    /// Create a workbook without scripts on a connection and write it, returns its view. The ephemeral workbook of the
    /// greeter is promoted by its first script.
    createWorkbook(connectionId: string, name: string | null, ephemeral: boolean, originalFileName?: string, workbookId?: string): WorkbookScripts {
        const outcome = this.dispatch('app', {
            kind: 'createWorkbook',
            value: { connectionId, name: name ?? undefined, ephemeral, originalFileName, workbookId },
        });
        if (!outcome.ok || typeof outcome.id !== 'string') throw new Error(outcome.error ?? 'the workbook was not created');
        this.store.flush();
        const created = this.store.get('workbook', outcome.id);
        if (created == null) throw new Error(`the workbook ${outcome.id} was not created`);
        return created;
    }

    /// Drop a workbook, its scripts leave the catalogs of their connections, its run stops and the computations of the
    /// results of its queries go. Its files stay.
    deleteWorkbook(workbookId: string): void {
        this.dispatch('app', { kind: 'deleteWorkbook', value: { workbookId } });
        this.store.flush();
    }

    /// Apply an event of the editor of a script and return the update for the editor, the projection of the script
    /// holds it instead of reading it again. The event names the text version that the editor shows, an editor that
    /// missed a change of the text gets the status `STALE_TEXT_VERSION`. `known` is the update that the editor holds,
    /// the runtime names it by its key (`editorUpdateKey`): the update leaves the analysis out if the editor holds the
    /// one of the script, it takes the arrays of `known` then. Null for a script that holds another session than the
    /// one the editor shows.
    applyEditorEvent(
        script: Pick<ScriptData, 'workbookId' | 'scriptKey' | 'sessionGeneration'>,
        event: core.buffers.editor.EditorEventT,
        known: core.buffers.editor.EditorUpdateT | null,
    ): core.buffers.editor.EditorUpdateT | null {
        if (this.stopping) return null;
        const knownKey = known == null ? null : this.scriptProjection.keyOf(known);
        // The runtime names the analysis that the editor holds
        event.knownAnalysis = null;
        const builder = new flatbuffers.Builder();
        builder.finish(event.pack(builder));
        // A refused event, e.g. an edit of a cloud preview or of a busy workbook, changes nothing: the editor shows the
        // text of the script again
        let outcome: core.EditorEventOutcome | null | undefined;
        try {
            outcome = core.perfMarks.measure('runtime:editorEvent', () => this.module.applyEditorEvent(script.workbookId, script.scriptKey, script.sessionGeneration, builder.asUint8Array(), knownKey));
        } catch (e: unknown) {
            this.logger.warn('Refused an editor event', { workbookId: script.workbookId, scriptKey: script.scriptKey.toString(), error: stringifyError(e) }, 'workbook_editor');
            return null;
        }
        if (outcome == null) return null;
        const update = core.readFlatBuffer(outcome.update, bb => core.buffers.editor.EditorUpdate.getRootAsEditorUpdate(bb)).unpack();
        if (update.analysisOmitted && known != null) core.takeKnownAnalysis(update, known);
        if (update.status === core.buffers.editor.EditorUpdateStatus.OK) {
            this.scriptProjection.hold(script.scriptKey, outcome.key, update);
        }
        return update;
    }

    /// Give the table parameters of a workbook to a session that is no script of it, e.g. the draft of the composer.
    /// Returns whether the analysis of the session is outdated by them.
    attachTableParameters(workbookId: string, session: core.DashQLScriptSession): boolean {
        return !this.stopping && this.module.attachTableParameters(workbookId, session.ptr.assertNotNull());
    }

    /// Restore the connections and the workbooks of the storage, the runtime takes them. Resolves once their views are
    /// in the store.
    async restore(progress?: (progress: core.RestoreProgress) => void): Promise<core.RestoreOutcome> {
        return await this.settled(this.live().restore(progress ?? null));
    }

    /// Restore a single workbook of the storage against the connections of the runtime, e.g. an imported one. Rejects
    /// if it can't be restored.
    async restoreWorkbook(workbookId: string): Promise<core.RestoreOutcome> {
        return await this.settled(this.live().restoreWorkbook(workbookId));
    }

    /// Delete the files of a workbook that was refused a load and drop it from the list
    async deleteInvalidWorkbook(workbookId: string): Promise<void> {
        await this.settled(this.live().deleteInvalidWorkbook(workbookId));
    }

    /// Delete a workbook with its files: the storage deletes the files, then the workbook leaves the runtime like with
    /// `deleteWorkbook`. Rejects with what the storage failed with, the workbook stays then.
    async removeWorkbook(workbookId: string): Promise<void> {
        await this.settled(this.live().removeWorkbook(workbookId));
    }

    // The attachments of workbooks

    /// Attach files to a workbook: the runtime names every Parquet file past the scripts and the other attachments,
    /// writes it through its storage writer and lists it in the view of the workbook, the one list of its attachments.
    /// Resolves with the names the files got and the refused files once the view is in the store, rejects with what the
    /// storage failed with.
    async attachFiles(workbookId: string, files: readonly core.AttachedFile[]): Promise<core.AttachFilesOutcome> {
        return await this.settled(this.live().attachFiles(workbookId, [...files]));
    }

    /// Rename an attachment of a workbook like a script: the scripts that read it read the new name, the runtime renames
    /// its file through the storage writer. `sales` becomes `sales-2` if a script or another attachment has the name.
    /// Resolves with the new file name once the view is in the store, null for a name that is unchanged or no plain file
    /// name. Rejects before anything changed if the runtime refuses the rename, e.g. of a cloud preview.
    async renameAttachment(workbookId: string, fileName: string, name: string): Promise<string | null> {
        return await this.settled(this.live().renameAttachment(workbookId, fileName, name));
    }

    /// Detach an attachment of a workbook: the view of the workbook no longer lists it and the runtime deletes its file
    /// through the storage writer, the scripts that read it keep their text. Resolves once the view is in the store,
    /// rejects with what the storage failed with, or before anything changed if the runtime refuses, e.g. a read-only
    /// workbook.
    async detachFile(workbookId: string, fileName: string): Promise<void> {
        await this.settled(this.live().detachFile(workbookId, fileName));
    }

    /// List the attachments of a workbook again, e.g. after one was removed or renamed in the storage. Resolves once the
    /// view of the workbook is in the store.
    async refreshAttachments(workbookId: string): Promise<void> {
        await this.settled(this.live().refreshAttachments(workbookId));
    }

    // The runs of workbooks

    /// Run the scripts of a workbook: all of them, the targets with what they need, or the scripts that a change of
    /// inputs affects. One run holds a workbook at a time, a run of the workbook takes its connections and starts only
    /// while they are idle; a change of inputs while the workbook is busy stops its run and starts once it is free.
    /// Resolves once the run ended and its view is in the store, `outcome.refused` tells why a run didn't start.
    async runWorkbook(workbookId: string, options: core.RunWorkbookOptions = {}, listener: RunWorkbookListener = {}): Promise<RunResult> {
        const script = listener.onScript;
        const result = await this.settled(this.live().runWorkbook(workbookId, options, {
            script: script == null ? undefined : (file, event, value) => script(file, scriptRunEvent(event, value)),
            prepareConnection: listener.prepareConnection,
        }));
        return { outcome: result.outcome, error: runError(result.outcome, result.error) };
    }

    /// Run a script of a workbook with the scripts it references, a refresh reads no cached results. A plan that fails
    /// and a run that fails before its statements show their error on the script. Resolves once the run ended and its
    /// view is in the store.
    async runScript(workbookId: string, scriptKey: number, options: core.RunScriptOptions = {}): Promise<RunResult> {
        const result = await this.settled(this.live().runScript(workbookId, scriptKey, options));
        return { outcome: result.outcome, error: runError(result.outcome, result.error) };
    }

    /// Stop the run of a workbook, the running statements are cancelled
    stopRun(workbookId: string): void {
        if (!this.stopping) this.module.stopRun(workbookId);
    }

    /// Check the native folders of workbooks for changes outside the app, e.g. when the window gets the focus
    checkWorkbookFolders(workbookIds: string[]): void {
        if (!this.stopping) this.module.checkWorkbookFolders(workbookIds);
    }

    /// Answer the question about a workbook that changed outside the app: `true` reloads it from disk, `false` keeps the
    /// version of the app and writes it over the disk, `null` gives no answer. The answer to an older question is ignored.
    answerExternalChange(workbookId: string, prompt: number, reload: boolean | null): void {
        if (!this.stopping) this.module.answerExternalChange(workbookId, prompt, reload);
    }

    /// Use the file of the stored result of a script while it is pinned, e.g. to read it: `callback` gets the name of the
    /// file below the results of the workbook, the pin is released once `callback` settled. Null if the script has none.
    async withStoredResult<T>(workbookId: string, script: string, callback: (name: string) => Promise<T>): Promise<T | null> {
        return await this.live().withStoredResult(workbookId, script, callback) as T | null;
    }

    // The imports and exports of workbooks

    /// The cached results that an export of a workbook would carry, e.g. to show their size before a save
    async exportedResults(workbookId: string): Promise<core.ExportedResults> {
        return await this.live().exportedResults(workbookId);
    }

    /// Export a workbook as a `.dashql` archive: the workbook tables as Parquet, the attachments and, if asked for, the
    /// cached results of the scripts. The connection params are sanitized for sharing. Resolves with the archive and
    /// the results it carries.
    async exportArchive(workbookId: string, options: ExportOptions = {}): Promise<{ archive: Blob; results: core.ExportedResults }> {
        const outcome = await this.live().exportWorkbook(workbookId, { ...options, format: 'archive' }, null);
        const archive = this.handles.get<Blob>(outcome.archive);
        if (outcome.archive != null) this.handles.release(outcome.archive);
        if (archive == null) throw new Error('the export wrote no archive');
        return { archive, results: outcome.results };
    }

    /// Export a workbook as a link that carries its archive inline, without cached results and, by default, without
    /// the catalogs. `linkBase` is the URL of the app that opens the link.
    async exportLink(workbookId: string, linkBase: string, options: Omit<ExportOptions, 'results'> = {}): Promise<string> {
        const outcome = await this.live().exportWorkbook(workbookId, { ...options, format: 'link', linkBase }, null);
        if (outcome.link == null) throw new Error('the export wrote no link');
        return outcome.link;
    }

    /// Export the workbook tables of a workbook, e.g. for a cloud. `consume` gets the rows and the Parquet files of the
    /// attachments and results, which stay readable until it settled. Resolves with the results that the tables carry.
    async exportTables(workbookId: string, options: ExportOptions, consume: (tables: WorkbookTables) => Promise<void>): Promise<core.ExportedResults> {
        const outcome = await this.live().exportWorkbook(workbookId, { ...options, format: 'tables' }, async exported => {
            const tables = emptyWorkbookTables();
            for (const name of WORKBOOK_TABLE_NAMES) (tables as unknown as Record<string, unknown>)[name] = exported.rows[name] ?? [];
            for (const entry of exported.data) {
                const file = this.handles.get<Blob | Uint8Array>(entry.file);
                if (file == null) continue;
                const bytes = file instanceof Blob ? file : new Blob([file as Uint8Array<ArrayBuffer>]);
                tables.data.set(entry.tableName, entry.crc32 == null ? { bytes } : { bytes, crc32: entry.crc32 });
            }
            await consume(tables);
        });
        return outcome.results;
    }

    /// Read a workbook to import: nothing is written until `commitImport`, `dropImport` lets go of it.
    /// Resolves with the workbook, the registered workbook with the same id and the questions about its connections.
    async readImport(source: ImportSource): Promise<core.ImportPreview> {
        const module = this.live();
        if (!('archive' in source)) return await module.readImport(source);
        const archive = this.handles.register(source.archive);
        try {
            return await module.readImport({ archive });
        } finally {
            this.handles.release(archive);
        }
    }

    /// Import a workbook that was read, with the answers to its questions. Resolves once the workbook was written and,
    /// unless it replaced a workbook or registered a native folder, restored and in the store.
    async commitImport(importId: number, answers: core.ImportAnswers, onStep?: (step: core.ImportStep, results: core.ImportedResults | null) => void): Promise<core.ImportOutcome> {
        return await this.settled(this.live().commitImport(importId, answers, onStep ?? null));
    }

    /// Let go of a workbook that was read to import and is not imported
    dropImport(importId: number): void {
        if (!this.stopping) this.module.dropImport(importId);
    }

    /// Duplicate a stored workbook: the copy gets a new id and " (copy)" after its name, shares the connections of the
    /// workbook and is restored. Resolves with the id of the copy once it is in the store.
    async duplicateWorkbook(workbookId: string): Promise<string> {
        return await this.settled(this.live().duplicateWorkbook(workbookId));
    }

    /// Move a workbook of the origin private file system into a native folder of the desktop app, its files there are
    /// verified before its files in the origin private file system go. The caller writes the pending writes of the
    /// workbook first and pauses the storage writer meanwhile, the app reloads afterwards.
    async relocateWorkbook(workbookId: string, dir: string): Promise<void> {
        await this.settled(this.live().relocateWorkbook(workbookId, dir));
    }

    /// Was the runtime destroyed, or is it being destroyed? The commands refuse then, and the views stay empty once the
    /// module is freed.
    get destroyed(): boolean {
        return this.stopping;
    }

    /// Take the changes of the runtime now
    flush(): void {
        this.store.flush();
    }

    /// Stop the runtime. The commands refuse from the call on. The module shuts down in its order (`shutdown` of the
    /// module): the runs stop, the catalog loader stops, the writes of the stored results and the pending writes of the
    /// storage finish, then the queries are cancelled and the computations go. A wait for a compute database that never
    /// came up ends. From then on the module calls the platform no more; the store takes the last changes, the module is
    /// freed, the requests and the OAuth flows of the platform are aborted and the result files that the runs kept are
    /// released.
    destroy(): Promise<void> {
        this.destroying ??= (async () => {
            this.stopping = true;
            this.computeDatabase.close();
            try {
                this.store.flush();
                await this.module.shutdown();
            } catch (error) {
                this.logger.error('The runtime failed to shut down', { error: stringifyError(error) }, LOG_CTX);
            } finally {
                await this.free();
            }
        })();
        return this.destroying;
    }

    /// Take the last changes and free the module, then let go of what the platform keeps for it
    private async free(): Promise<void> {
        // The last changes may read the views of slices that the shutdown marked, e.g. the sessions of scripts that the
        // projection holds until it is destroyed
        this.store.flush();
        this.scriptProjection.destroy();
        this.freed = true;
        this.catalogs.clear();
        this.module.free();
        this.store.dispose();
        this.requests.abortAll();
        this.queries.dispose();
        // A removal that fails leaves the mount, the database of a platform that is gone has none
        await this.attachmentMounts.unmountAll();
        await this.pins.close();
    }
}
