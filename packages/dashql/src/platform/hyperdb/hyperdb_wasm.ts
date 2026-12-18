import * as arrow from 'apache-arrow';
// Types only: the platform loads the build of hyperdb-wasm and passes its engine, Node loads it only when it runs queries
import type {
    HyperDB as BrowserHyperDBEngine,
    HyperDBConnection as HyperDBEngineConnection,
    MemoryDirectory,
    MountedResource,
    MountOptions,
    QueryInfo,
} from 'hyperdb-wasm';

import type {
    EmbeddedAttachedDatabase,
    EmbeddedComputeDatabase,
    EmbeddedConnection,
    EmbeddedConnectionOptions,
    EmbeddedDatabaseAlias,
    EmbeddedExtension,
    EmbeddedExtensionArtifact,
    EmbeddedExtensionFunction,
    EmbeddedResultStream,
    ExternalDirectoryMode,
    EmbeddedTableInsertOptions,
} from '../embedded_database.js';
import { prepareHyperArrowInsert } from './hyperdb_arrow_insert.js';
import { quoteIdentifier, quoteLiteral } from '../utils/sql_quote.js';
import { type Logger, stringifyError } from '../logger/logger.js';
import { LogLevel } from '../logger/log_buffer.js';
import { opfsPathOf } from '../opfs_root.js';

export type { HyperDBSettings } from 'hyperdb-wasm';
/// The engine of hyperdb-wasm. The browser build mounts files, directory handles and directories of the origin private
/// file system by their paths, the build of Node folders of the host by their paths, both mount files in memory as a
/// memory directory.
export type HyperDBEngine = Omit<BrowserHyperDBEngine, 'mount'> & {
    mount(source: File | FileSystemDirectoryHandle | string | MemoryDirectorySource, options: MountOptions): Promise<MountedResource>;
};
/// A memory directory as the engine takes it: an object of its shape, the engine makes the directory of it. The
/// adapter loads no code of hyperdb-wasm, the platform passes the engine.
type MemoryDirectorySource = Pick<MemoryDirectory, 'kind' | 'files'>;
/// The client of the engine worker. Tests share one between test frames, every frame wraps it in its own HyperDBEngine.
export type HyperDBClient = ConstructorParameters<typeof BrowserHyperDBEngine>[0];

/// What the engine mounts for a directory: a directory of the host has a path (`node/node_directory_handle.ts`). A
/// directory of the origin private file system is mounted by its path below the root, the worker of the engine opens it
/// itself: a handle would have to cross to the worker, and WKWebView clones no handles. Any other directory, e.g. one
/// that the user picked, is mounted by its handle.
async function mountSource(handle: FileSystemDirectoryHandle): Promise<FileSystemDirectoryHandle | string> {
    const hostPath = (handle as { hostPath?: unknown }).hostPath;
    if (typeof hostPath === 'string') return hostPath;
    return (await opfsPathOf(handle)) ?? handle;
}
/// A response of the engine client
export type HyperDBResult = Awaited<ReturnType<HyperDBClient['connect']>>;

/// The result of statements without result, Hyper sends no Arrow IPC for them.
const EMPTY_RESULT_IPC = arrow.tableToIPC(arrow.tableFromArrays({}), 'stream');

export interface HyperDBOptions {
    /// The database of the compute tables, created on startup and dropped on termination
    computeDatabasePath?: string;
    /// The database attached as "hyper", created on startup and dropped on termination
    defaultDatabasePath?: string;
    /// The database of the snippet search, attached as "__dashql_snippets", created on startup and dropped on termination
    snippetsDatabasePath?: string;
    /// Terminate the engine with the database. Tests share one engine client between databases.
    terminateEngine?: boolean;
    /// Mount a file of a statement, e.g. the Arrow IPC of an insert, or a registered file. The browser build mounts the
    /// file itself (the default), the build of Node mounts only files of the host (`node/node_hyperdb.ts`).
    mountFile?: MountFile;
    /// Logs every statement and every opened session at debug level, with the times of Hyper
    logger?: Logger | null;
}

/// The functions of an extension that the engine connection creates at once, an install reports its progress after each
/// batch
const EXTENSION_BATCH_SIZE = 5;

/// The SQL states of a BEGIN in a transaction, and in one that failed
const ACTIVE_TRANSACTION = '25001';
const FAILED_TRANSACTION = '25P02';

/// The target of the debug log of the statements and sessions of the embedded Hyper
const QUERY_LOG_TARGET = 'hyperdb_query';
/// The characters of a statement and of a client context that the debug log keeps
const QUERY_LOG_TEXT_LENGTH = 300;

/// A text for the debug log: whitespace collapsed, cut after QUERY_LOG_TEXT_LENGTH characters
function logText(text: string): string {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    return collapsed.length <= QUERY_LOG_TEXT_LENGTH ? collapsed : `${collapsed.slice(0, QUERY_LOG_TEXT_LENGTH)}…`;
}

/// Milliseconds of seconds that Hyper reports, empty without
function hyperMs(seconds: number | null | undefined): string {
    return seconds == null ? '' : (seconds * 1000).toFixed(1);
}

/// Mount a file in the engine at a path
export type MountFile = (engine: HyperDBEngine, file: File, path: string) => Promise<MountedResource>;

/// Mount the file itself, the browser build does
const MOUNT_FILE: MountFile = async (engine, file, path) => await engine.mount(file, { path });

async function* prependChunk(first: Uint8Array, rest: AsyncGenerator<Uint8Array, unknown>): AsyncGenerator<Uint8Array> {
    yield first;
    yield* rest;
}

async function* singleChunk(chunk: Uint8Array): AsyncGenerator<Uint8Array> {
    yield chunk;
}

function yieldToEventLoop(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 0));
}

// Pooled connections stay attached to their default database when closed and are reused.
// ATTACH is expensive since Hyper loads the statistics of every table in the database, and the compute code
// opens a connection per statement. Connections are only pooled when the caller opts in.
// A session keeps the client context it was connected with, the sessions are pooled per client context.
export const MAX_IDLE_SESSIONS = 4;

/// The key of the idle sessions with a default database, attached databases and a client context
function poolKey(alias: string | null, attached: readonly EmbeddedAttachedDatabase[], clientContext: string | null): string {
    const databases = [alias ?? '', ...attached.map(database => `${database.alias}=${database.path}`)].join(',');
    return clientContext == null ? databases : `${databases}:${clientContext}`;
}

export class HyperDB implements EmbeddedComputeDatabase {
    private readonly sessions = new Set<HyperDBSession>();
    /// The idle pooled sessions by default database alias and client context, see poolKey()
    private readonly idleSessions = new Map<string, HyperDBSession[]>();
    /// The sessions of connect calls that are still attaching their database
    private readonly openingSessions = new Set<Promise<HyperDBSession>>();
    private initialization: Promise<void> | null = null;
    private termination: Promise<void> | null = null;
    private terminated = false;
    private databaseOperation: Promise<void> = Promise.resolve();
    private readonly terminateEngine: boolean;
    private readonly computeDatabasePath: string | null;
    private readonly defaultDatabasePath: string | null;
    private readonly snippetsDatabasePath: string | null;
    private readonly mountFileIn: MountFile;
    /// The attached databases that were created unless they existed, by path, once per instance
    private readonly attachedDatabaseCreations = new Map<string, Promise<void>>();
    private readonly externalFiles = new Map<string, MountedResource>();
    private readonly externalDirectories = new Map<string, MountedResource>();
    private readonly logger: Logger | null;

    constructor(
        private readonly engine: HyperDBEngine,
        options: HyperDBOptions = {},
    ) {
        this.computeDatabasePath = options.computeDatabasePath ?? null;
        this.defaultDatabasePath = options.defaultDatabasePath ?? null;
        this.snippetsDatabasePath = options.snippetsDatabasePath ?? null;
        this.terminateEngine = options.terminateEngine ?? true;
        this.mountFileIn = options.mountFile ?? MOUNT_FILE;
        this.logger = options.logger ?? null;
    }

    static async create(engine: HyperDBEngine, options?: HyperDBOptions): Promise<HyperDB> {
        const database = new HyperDB(engine, options);
        await database.initialize();
        return database;
    }

    async connect(options: EmbeddedConnectionOptions = {}): Promise<HyperDBConnection> {
        await this.initialize();
        if (this.termination || this.terminated) {
            throw new Error('database is terminated');
        }
        const alias = options.defaultDatabase === null ? null : options.defaultDatabase ?? '__dashql_compute';
        const clientContext = options.clientContext == null ? null : JSON.stringify(options.clientContext);
        const attached = options.attachedDatabases ?? [];
        let pool: HyperDBSession[] | null = null;
        if (options.pooled) {
            const key = poolKey(alias, attached, clientContext);
            pool = this.idleSessions.get(key) ?? [];
            this.idleSessions.set(key, pool);
        }
        const release = (session: HyperDBSession) => this.releaseSession(session, pool);

        const idle = pool?.pop();
        if (idle != null) {
            return new HyperDBConnection(idle, release);
        }

        for (const database of attached) await this.createAttachedDatabase(database.path);
        const opening = this.openSession(alias == null ? null : this.databasePath(alias), alias ?? '', attached, clientContext);
        this.openingSessions.add(opening);
        try {
            return new HyperDBConnection(await opening, release);
        } finally {
            this.openingSessions.delete(opening);
        }
    }

    /// The path of the database that is attached under an alias
    private databasePath(alias: EmbeddedDatabaseAlias): string | null {
        switch (alias) {
            case '__dashql_compute':
                return this.computeDatabasePath;
            case 'hyper':
                return this.defaultDatabasePath;
            case '__dashql_snippets':
                return this.snippetsDatabasePath;
        }
    }

    /// Create an attached database unless it exists. Only dropAttachedDatabase drops it, so its tables outlive the
    /// instance.
    private async createAttachedDatabase(path: string): Promise<void> {
        let creation = this.attachedDatabaseCreations.get(path);
        if (creation == null) {
            creation = this.runDatabaseOperation(async () => {
                await this.executeDatabaseStatement(`CREATE DATABASE IF NOT EXISTS ${quoteIdentifier(path)}`);
            });
            this.attachedDatabaseCreations.set(path, creation);
            creation.catch(() => this.attachedDatabaseCreations.delete(path));
        }
        await creation;
    }

    /// Drop a database that sessions attached, unless it doesn't exist. Hyper refuses while a session attaches it.
    async dropAttachedDatabase(path: string): Promise<void> {
        await this.attachedDatabaseCreations.get(path)?.catch(() => {});
        await this.runDatabaseOperation(async () => {
            await this.executeDatabaseStatement(`DROP DATABASE IF EXISTS ${quoteIdentifier(path)}`);
            this.attachedDatabaseCreations.delete(path);
        });
    }

    /// The paths of the databases that are created on startup and dropped on termination
    private databasePaths(): string[] {
        return [this.computeDatabasePath, this.defaultDatabasePath, this.snippetsDatabasePath].filter(path => path != null);
    }

    /// Open an engine connection with the database attached under the alias.
    /// A termination waits for the opening sessions, they close themselves if it started while they were attaching.
    private async openSession(databasePath: string | null, alias: string, attached: readonly EmbeddedAttachedDatabase[], clientContext: string | null): Promise<HyperDBSession> {
        // Hyper logs the client context as ctx.client of the query events of the session
        const started = performance.now();
        const connection = await this.engine.connect(clientContext == null
            ? undefined
            : { settings: { external_client_context: clientContext } });
        const connected = performance.now();
        if (this.termination || this.terminated) {
            await connection.close();
            throw new Error('database is terminated');
        }

        const session = new HyperDBSession(connection, this.mountFile, () => {
            this.sessions.delete(session);
        }, databasePath == null ? undefined : alias, this.logger, clientContext);
        try {
            if (databasePath != null) {
                await session.query(`ATTACH DATABASE ${quoteIdentifier(databasePath)} AS ${quoteIdentifier(alias)}`);
            }
            for (const database of attached) {
                await session.query(`ATTACH DATABASE ${quoteIdentifier(database.path)} AS ${quoteIdentifier(database.alias)}`);
            }
            if (this.termination || this.terminated) {
                throw new Error('database is terminated');
            }
        } catch (error) {
            await session.close();
            throw error;
        }
        this.sessions.add(session);
        this.logger?.debug('Opened a Hyper session', {
            database: alias,
            attached: attached.map(database => database.alias).join(','),
            client: clientContext == null ? '' : logText(clientContext),
            connectMs: (connected - started).toFixed(1),
            attachMs: (performance.now() - connected).toFixed(1),
        }, QUERY_LOG_TARGET);
        return session;
    }

    /// Mount a file for a statement of a session
    private readonly mountFile = async (file: File, path: string): Promise<MountedResource> =>
        await this.mountFileIn(this.engine, file, path);

    private async releaseSession(session: HyperDBSession, pool: HyperDBSession[] | null): Promise<void> {
        if (pool != null && session.reusable && !this.termination && !this.terminated
            && pool.length < MAX_IDLE_SESSIONS) {
            pool.push(session);
            return;
        }
        await session.close();
    }

    async getVersion(): Promise<string> {
        const connection = await this.connect();
        try {
            const result = await connection.query('SELECT version() AS version');
            const version = result.getChild('version')?.get(0);
            if (typeof version !== 'string') {
                throw new Error('version query returned an invalid result');
            }
            return version;
        } finally {
            await connection.close();
        }
    }

    async registerExternalFile(name: string, blob: Blob, path?: string, signal?: AbortSignal): Promise<string> {
        return await this.runDatabaseOperation(async () => {
            throwIfAborted(signal);
            path ??= externalMountPath(name);
            validateExternalMountPath(path);
            // The engine wants a file name without separators, the last path component is one.
            const file = new File([blob], path.slice(path.lastIndexOf('/') + 1), { type: blob.type });
            const resource = await this.mountFile(file, path);
            if (signal?.aborted) {
                try {
                    await resource.close();
                } catch {
                    // Termination retries the removal.
                    this.externalFiles.set(path, resource);
                }
                throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
            }
            this.externalFiles.set(path, resource);
            return path;
        });
    }

    async removeExternalFile(path: string): Promise<void> {
        await this.runDatabaseOperation(async () => {
            const resource = this.externalFiles.get(path);
            if (resource == null) throw new Error(`external file is not registered: ${path}`);
            await resource.close();
            this.externalFiles.delete(path);
        });
    }

    async registerExternalDirectory(
        handle: FileSystemDirectoryHandle,
        path: string | undefined,
        mode: ExternalDirectoryMode,
    ): Promise<string> {
        return await this.runDatabaseOperation(async () => {
            path ??= externalMountPath(handle.name);
            validateExternalMountPath(path);
            const resource = await this.engine.mount(await mountSource(handle), { path, mode });
            this.externalDirectories.set(path, resource);
            return path;
        });
    }

    async registerMemoryDirectory(files: Readonly<Record<string, Blob>>, path: string): Promise<string> {
        return await this.runDatabaseOperation(async () => {
            validateExternalMountPath(path);
            const resource = await this.engine.mount({ kind: 'memory-directory', files }, { path, mode: 'read' });
            this.externalDirectories.set(path, resource);
            return path;
        });
    }

    async removeExternalDirectory(path: string): Promise<void> {
        await this.runDatabaseOperation(async () => {
            const resource = this.externalDirectories.get(path);
            if (resource == null) throw new Error(`external directory is not registered: ${path}`);
            await resource.close();
            this.externalDirectories.delete(path);
        });
    }

    async refreshExternalDirectory(path: string): Promise<void> {
        await this.runDatabaseOperation(async () => {
            const resource = this.externalDirectories.get(path);
            if (resource == null) throw new Error(`external directory is not registered: ${path}`);
            await resource.refresh();
        });
    }

    async terminate(): Promise<void> {
        if (this.terminated) {
            return;
        }
        if (!this.termination) {
            this.termination = (async () => {
                try {
                    await this.databaseOperation;
                    await Promise.allSettled([...this.openingSessions]);
                    this.idleSessions.clear();
                    // A failed close must not leave the other closes running into a retried termination
                    const closes = await Promise.allSettled([...this.sessions].map(session => session.closeForTermination()));
                    const failed = closes.find(close => close.status === 'rejected');
                    if (failed) throw failed.reason;
                    for (const mounts of [this.externalFiles, this.externalDirectories]) {
                        for (const [path, resource] of mounts) {
                            await resource.close();
                            mounts.delete(path);
                        }
                    }
                    for (const path of this.databasePaths()) {
                        await this.executeDatabaseStatement(`DROP DATABASE ${quoteIdentifier(path)}`);
                    }
                    if (this.terminateEngine) {
                        await this.engine.terminate();
                    }
                    this.terminated = true;
                } catch (error) {
                    this.termination = null;
                    throw error;
                }
            })();
        }
        await this.termination;
    }

    private async initialize(): Promise<void> {
        if (this.terminated) {
            throw new Error('database is terminated');
        }
        if (!this.initialization) {
            this.initialization = (async () => {
                const started = performance.now();
                await this.engine.ready();
                const ready = performance.now();
                for (const path of this.databasePaths()) {
                    await this.executeDatabaseStatement(`CREATE DATABASE ${quoteIdentifier(path)}`);
                }
                this.logger?.debug('Initialized the embedded Hyper', {
                    readyMs: (ready - started).toFixed(1),
                    createDatabasesMs: (performance.now() - ready).toFixed(1),
                }, QUERY_LOG_TARGET);
            })().catch(error => {
                this.initialization = null;
                throw error;
            });
        }
        await this.initialization;
    }

    private async runDatabaseOperation<T>(operation: () => Promise<T>): Promise<T> {
        const previous = this.databaseOperation;
        let release!: () => void;
        this.databaseOperation = new Promise(resolve => { release = resolve; });
        await previous;
        try {
            if (this.termination || this.terminated) throw new Error('database is terminated');
            return await operation();
        } finally {
            release();
        }
    }

    private async executeDatabaseStatement(statement: string): Promise<void> {
        const session = new HyperDBSession(await this.engine.connect(), this.mountFile, () => {}, undefined, this.logger);
        try {
            await session.query(statement);
        } finally {
            await session.close();
        }
    }
}

function externalMountPath(name: string): string {
    // Mount paths allow only ASCII components and at most 200 bytes below /mnt/external/.
    const component = name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200);
    return `/mnt/external/${!component || component === '.' || component === '..' ? 'file' : component}`;
}

function validateExternalMountPath(path: string): void {
    const prefix = '/mnt/external/';
    const relativePath = path.startsWith(prefix) ? path.slice(prefix.length) : '';
    if (
        relativePath.length === 0 ||
        new TextEncoder().encode(relativePath).byteLength > 200 ||
        relativePath.split('/').some(component => !/^[A-Za-z0-9._-]+$/.test(component) || component === '.' || component === '..')
    ) {
        throw new Error('external mount path must be below /mnt/external/ with ASCII path components');
    }
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

/// A connection lease handed out by HyperDB.connect().
/// Closing it releases the physical session, which HyperDB may hand to the next lease.
/// The lease stays closed, so a stale reference cannot run statements on a reused session.
export class HyperDBConnection implements EmbeddedConnection {
    private closed = false;

    constructor(
        private readonly session: HyperDBSession,
        private readonly release: (session: HyperDBSession) => Promise<void>,
    ) {}

    async close(): Promise<void> {
        if (this.closed) {
            return;
        }
        if (this.session.active) {
            throw new Error('connection has an active operation');
        }
        this.closed = true;
        await this.release(this.session);
    }

    async query(query: string, abort?: AbortSignal): Promise<arrow.Table> {
        this.checkOpen();
        return await this.session.query(query, abort);
    }

    async queryStream(query: string, abort?: AbortSignal): Promise<EmbeddedResultStream> {
        this.checkOpen();
        return await this.session.queryStream(query, abort);
    }

    async insertArrowTable(table: arrow.Table, options: EmbeddedTableInsertOptions): Promise<void> {
        this.checkOpen();
        await this.session.insertArrowTable(table, options);
    }

    async createTableAs(name: string, query: string, abort?: AbortSignal): Promise<void> {
        this.checkOpen();
        await this.session.createTableAs(name, query, abort);
    }

    async installExtension(artifact: EmbeddedExtensionArtifact, allowedOrigins: readonly string[], abort?: AbortSignal, onProgress?: (functions: number) => void): Promise<EmbeddedExtension> {
        this.checkOpen();
        return await this.session.installExtension(artifact, allowedOrigins, abort, onProgress);
    }

    extensions(): readonly EmbeddedExtension[] {
        return this.session.extensions();
    }

    async dropExtension(name: string, abort?: AbortSignal): Promise<void> {
        this.checkOpen();
        await this.session.dropExtension(name, abort);
    }

    private checkOpen(): void {
        if (this.closed) {
            throw new Error('connection is closed');
        }
    }
}

/// The result batches of a session query.
/// Arrow readers never close their source, so the stream stops the query of the session itself.
class HyperDBResultStream implements EmbeddedResultStream {
    constructor(
        /// The reader of the Arrow IPC chunks
        private readonly reader: arrow.AsyncRecordBatchStreamReader,
        /// Stops the query and waits until the session is free
        private readonly stop: () => Promise<void>,
    ) {}

    get schema(): arrow.Schema {
        return this.reader.schema;
    }

    async next(): Promise<IteratorResult<arrow.RecordBatch>> {
        try {
            const next = await this.reader.next();
            if (next.done) await this.stop();
            return next;
        } catch (error) {
            await this.stop();
            throw error;
        }
    }

    async cancel(): Promise<void> {
        await this.stop();
    }

    async *[Symbol.asyncIterator](): AsyncGenerator<arrow.RecordBatch> {
        try {
            for (let next = await this.next(); !next.done; next = await this.next()) {
                yield next.value;
            }
        } finally {
            await this.stop();
        }
    }
}

/// The running query of a session
interface HyperDBSessionQuery {
    /// The Arrow IPC chunks of the query
    chunks: AsyncGenerator<Uint8Array, QueryInfo | undefined>;
    /// Cancels the query when the session terminates
    cancellation: AbortController;
}

/// A physical engine connection.
class HyperDBSession {
    private closed = false;
    /// Set while an operation runs, the engine connection serves one at a time.
    active = false;
    /// Cleared when a query could not be cancelled or finished, the session must not be reused then.
    reusable = true;
    private closing: Promise<void> | null = null;
    /// The running query, if any
    private current: HyperDBSessionQuery | null = null;
    /// The extensions that the session installed by name
    private readonly installedExtensions = new Map<string, EmbeddedExtension>();

    constructor(
        private readonly connection: HyperDBEngineConnection,
        private readonly mountFile: (file: File, path: string) => Promise<MountedResource>,
        private readonly onClose: () => void,
        private readonly databaseAlias?: string,
        /// Logs every statement of the session at debug level, null without
        private readonly logger: Logger | null = null,
        /// The client context of the session as JSON, for the debug log
        private readonly clientContext: string | null = null,
    ) {}

    async close(): Promise<void> {
        if (this.closed) {
            return;
        }
        if (this.active) {
            throw new Error('connection has an active operation');
        }
        await this.closeImpl();
    }

    async query(query: string, abort?: AbortSignal): Promise<arrow.Table> {
        const stream = await this.queryStream(query, abort);
        const batches: arrow.RecordBatch[] = [];
        for await (const batch of stream) {
            batches.push(batch);
        }
        return new arrow.Table(stream.schema, batches);
    }

    async queryStream(query: string, abort?: AbortSignal): Promise<EmbeddedResultStream> {
        this.begin();
        const chunks = this.startQuery(query, abort);
        const cancellation = this.current!.cancellation;
        const stop = async () => {
            cancellation.abort(new DOMException('The result stream was cancelled', 'AbortError'));
            await chunks.return(undefined).catch(() => {});
        };
        const first = await chunks.next();
        const source = first.done ? singleChunk(EMPTY_RESULT_IPC) : prependChunk(first.value, chunks);
        try {
            const reader = await arrow.RecordBatchReader.from(source);
            if (!reader.isAsync() || !reader.isStream()) {
                throw new Error('query did not produce an Arrow stream');
            }
            await reader.open();
            return new HyperDBResultStream(reader, stop);
        } catch (error) {
            await stop();
            throw error;
        }
    }

    /// Insert an Arrow table through an external scan of its Arrow IPC stream, mounted as a file.
    async insertArrowTable(table: arrow.Table, options: EmbeddedTableInsertOptions): Promise<void> {
        if (!options.name) {
            throw new Error('Arrow insert table name must not be empty');
        }
        const insert = prepareHyperArrowInsert(table);
        this.begin();
        let resource: MountedResource | null = null;
        try {
            const name = `__dashql_insert_${crypto.randomUUID().replace(/-/g, '_')}.arrows`;
            const path = `/mnt/external/${name}`;
            // tableToIPC writes into a fresh ArrayBuffer.
            const bytes = arrow.tableToIPC(insert.table, 'stream') as Uint8Array<ArrayBuffer>;
            resource = await this.mountFile(new File([bytes], name), path);
            const target = options.schema == null
                ? quoteIdentifier(options.name)
                : `${quoteIdentifier(options.schema)}.${quoteIdentifier(options.name)}`;
            const source = `SELECT * FROM external(${quoteLiteral(path)}, format => 'arrowstream', columns => descriptor(${insert.columns}))`;
            await this.drain(this.startQuery(
                options.create ?? true ? `CREATE TABLE ${target} AS ${source}` : `INSERT INTO ${target} ${source}`,
                options.abort,
            ));
        } finally {
            this.active = false;
            await resource?.close();
        }
    }

    /// Read the chunks of a statement to the end
    private async drain(chunks: AsyncGenerator<Uint8Array, QueryInfo | undefined>): Promise<void> {
        let next = await chunks.next();
        while (!next.done) {
            next = await chunks.next();
        }
    }

    async createTableAs(name: string, query: string, abort?: AbortSignal): Promise<void> {
        await this.query(`CREATE TABLE ${quoteIdentifier(name)} AS ${query}`, abort);
    }

    /// Install an extension with the engine connection. Its functions become temporary functions of the session. A session
    /// that installed one is not pooled again, the functions stay until it closes. The engine connection reports no
    /// progress, so it installs a batch of the functions at a time.
    async installExtension(artifact: EmbeddedExtensionArtifact, allowedOrigins: readonly string[], abort?: AbortSignal, onProgress?: (functions: number) => void): Promise<EmbeddedExtension> {
        this.begin();
        try {
            const { name, version, source, sha256, functionNames, file } = artifact;
            if (this.installedExtensions.has(name)) throw new Error(`${name} is already installed`);
            await this.checkNoTransaction();
            this.reusable = false;
            const functions: EmbeddedExtensionFunction[] = [];
            try {
                while (functions.length < functionNames.length) {
                    const batch = functionNames.slice(functions.length, functions.length + EXTENSION_BATCH_SIZE);
                    const created = await this.connection.installExtension({ file, sha256 }, {
                        functions: batch.map(name => ({ name, httpAllowedOrigins: allowedOrigins })),
                        signal: abort,
                    });
                    functions.push(...created.map(fn => ({
                        name: fn.name,
                        arguments: fn.arguments,
                        returns: fn.returns,
                        // The engine declared the parameters with the defaults of the optional ones, DROP FUNCTION names none
                        signature: `${quoteIdentifier(fn.name)}(${fn.arguments.replaceAll(' DEFAULT NULL', '')})`,
                    })));
                    onProgress?.(functions.length);
                }
            } catch (error) {
                // The engine connection undid the batch that failed, the batches before it are still there
                try {
                    await this.dropFunctions(functions);
                } catch (failure) {
                    throw new Error(`${stringifyError(error)}; could not drop the functions that the install created`, { cause: failure });
                }
                throw error;
            }
            const extension: EmbeddedExtension = { name, version, source, sha256, functions };
            this.installedExtensions.set(name, extension);
            return extension;
        } finally {
            this.active = false;
        }
    }

    /// The engine installs the functions in a transaction of its own, a single one without: a transaction of the user
    /// must not be open, also not a failed one. Hyper only tells with a BEGIN.
    private async checkNoTransaction(): Promise<void> {
        try {
            await this.connection.execute('BEGIN');
        } catch (error) {
            const state = error instanceof Error && 'sqlState' in error ? error.sqlState : null;
            if (state !== ACTIVE_TRANSACTION && state !== FAILED_TRANSACTION) throw error;
            throw new Error('finish the current transaction before installing an extension', { cause: error });
        }
        await this.connection.execute('COMMIT');
    }

    /// The extensions that the session installed
    extensions(): EmbeddedExtension[] {
        return [...this.installedExtensions.values()];
    }

    async dropExtension(name: string, abort?: AbortSignal): Promise<void> {
        this.begin();
        try {
            const installed = this.installedExtensions.get(name);
            if (installed == null) throw new Error(`${name} is not installed`);
            await this.dropFunctions(installed.functions, abort);
            this.installedExtensions.delete(name);
        } finally {
            this.active = false;
        }
    }

    /// Drop functions of an extension, one statement each, the ones that a statement dropped already too. After a failure
    /// another drop drops the rest.
    private async dropFunctions(functions: readonly EmbeddedExtensionFunction[], abort?: AbortSignal): Promise<void> {
        for (const fn of functions) {
            await this.connection.query(`DROP FUNCTION IF EXISTS ${fn.signature}`, { signal: abort });
        }
    }

    async closeForTermination(): Promise<void> {
        // The running query of a close is its detach, aborting it would keep the database attached
        if (this.closing) {
            await this.closing;
            return;
        }
        const current = this.current;
        if (current != null) {
            current.cancellation.abort(new Error('database is terminating'));
            await current.chunks.return(undefined).catch(() => {});
            // A query that never started has nothing running in the engine.
            if (this.current === current) this.finishQuery();
        }
        while (this.active) {
            await yieldToEventLoop();
        }
        await this.closeImpl();
    }

    /// Start a query of the running operation, the returned chunks run it as they are read.
    private startQuery(query: string, abort?: AbortSignal): AsyncGenerator<Uint8Array, QueryInfo | undefined> {
        const cancellation = new AbortController();
        const signal = abort == null ? cancellation.signal : AbortSignal.any([abort, cancellation.signal]);
        const chunks = this.readChunks(query, signal);
        this.current = { chunks, cancellation };
        return chunks;
    }

    private async *readChunks(query: string, signal: AbortSignal): AsyncGenerator<Uint8Array, QueryInfo | undefined> {
        const started = performance.now();
        const stream = this.connection.queryStreamIPC(query, { signal });
        const chunks = stream[Symbol.asyncIterator]();
        try {
            for (;;) {
                const next = await chunks.next();
                if (next.done) break;
                yield next.value;
            }
            return await stream.info;
        } finally {
            // An aborted scan rejects at once, return() waits until the engine connection finished the query.
            await chunks.return?.(undefined).catch(() => {});
            // The query information is only missing when the query could not be cancelled or finished.
            if (!signal.aborted && !await stream.info.then(() => true, () => false)) {
                this.reusable = false;
            }
            this.finishQuery();
            if (this.logger != null && this.logger.buffer.getMinLogLevel() <= LogLevel.Debug) {
                this.logQuery(this.logger, query, performance.now() - started, stream.info);
            }
        }
    }

    /// Log a statement that ended: the time until the app read its end (wallMs) and the times of Hyper. The difference
    /// of wallMs and elapsedMs is time outside of the engine, e.g. a busy main thread or the messages to the worker;
    /// scheduleMs is the time the statement waited inside Hyper for a thread.
    private logQuery(logger: Logger, query: string, wallMs: number, info: Promise<QueryInfo>): void {
        const details = {
            database: this.databaseAlias ?? '',
            client: this.clientContext == null ? '' : logText(this.clientContext),
            sql: logText(query),
            wallMs: wallMs.toFixed(1),
        };
        void info.then(info => {
            const timings = info.timings;
            logger.debug('Hyper statement ended', {
                ...details,
                status: info.status,
                elapsedMs: hyperMs(timings.elapsedSeconds),
                scheduleMs: hyperMs(timings.timeToScheduleSeconds),
                parseMs: hyperMs(timings.parsingSeconds),
                compileMs: hyperMs(timings.compilationSeconds),
                executeMs: hyperMs(timings.executionSeconds),
                firstResultMs: hyperMs(timings.timeToFirstResultSeconds),
                rows: info.rowCount?.toString() ?? '',
            }, QUERY_LOG_TARGET);
        }, error => {
            logger.debug('Hyper statement ended without its information', { ...details, error: String(error) }, QUERY_LOG_TARGET);
        });
    }

    private begin(): void {
        this.checkOpen();
        if (this.active) {
            throw new Error('connection has an active operation');
        }
        this.active = true;
    }

    private finishQuery(): void {
        this.current = null;
        this.active = false;
    }

    private async closeImpl(): Promise<void> {
        if (!this.closing) {
            this.closing = (async () => {
                if (this.databaseAlias != null) {
                    await this.query(`DETACH DATABASE ${quoteIdentifier(this.databaseAlias)}`);
                }
                await this.connection.close();
                this.closed = true;
                this.onClose();
            })().catch(error => {
                this.closing = null;
                throw error;
            });
        }
        await this.closing;
    }

    private checkOpen(): void {
        if (this.closed) {
            throw new Error('connection is closed');
        }
    }
}

