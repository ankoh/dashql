import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { DashQL, type ExtensionDirectory, type ExtensionSource } from '../../core/index.js';
import type { EmbeddedConnection } from '../embedded_database.js';
import { resolveExtension, type ExtensionResolver } from '../hyperdb/hyperdb_extensions.js';
import { exportParquet } from '../hyperdb/hyperdb_parquet_export.js';
import type { HyperDB } from '../hyperdb/hyperdb_wasm.js';
import { quoteLiteral } from '../utils/sql_quote.js';
import { openTestHyperDB } from '../testing/test_hyperdb.js';
import { WebHttpClient } from '../web_http_client.js';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;

// The Wasm component of tpch, which Bazel downloads (MODULE.bazel): its path in the runfiles
function tpchWasm(): string {
    const file = process.env.DBDCX_TPCH_WASM;
    if (file == null) throw new Error('DBDCX_TPCH_WASM names no file, the test runs in Bazel');
    return path.resolve(process.env.JS_BINARY__RUNFILES ?? '.', file);
}

/// The table functions of tpch, as its manifest declares them
const TPCH_FUNCTIONS = ['customer', 'lineitem', 'nation', 'orders', 'part', 'partsupp', 'region', 'supplier'].map(table => ({
    name: `tpch_${table}`,
    kind: 'table',
    description: `The rows of the table ${table} of TPC-H`,
    parameters: [
        { name: 'sf', kind: 'scalar', type: { name: 'double' } },
        { name: 'children', kind: 'scalar', type: { name: 'integer' }, optional: true },
        { name: 'step', kind: 'scalar', type: { name: 'integer' }, optional: true },
    ],
}));
/// The builds of tpch of the registry, one of each channel, the same component
const MAIN_COMMIT = 'a'.repeat(40);
const RELEASE_COMMIT = 'b'.repeat(40);

/// Write the result of a query as Parquet file with Hyper
async function parquet(database: HyperDB, query: string): Promise<Uint8Array> {
    return await exportParquet(database, async file => {
        const connection = await database.connect();
        try {
            await connection.query(`COPY (${query}) TO ${quoteLiteral(file)} WITH (format => 'parquet')`);
        } finally {
            await connection.close();
        }
    });
}

/// A registry of extensions on a loopback address with tpch, its files as the community registry has them
async function serveRegistry(database: HyperDB): Promise<{ url: string; server: Server }> {
    const wasm = await readFile(tpchWasm());
    const sha256 = createHash('sha256').update(wasm).digest('hex');
    const file = (channel: string, commit: string) => `extensions/tpch/${channel}/${commit}/tpch-wasm32-wasip1.wasm`;
    const build = (channel: string, version: string, commit: string) => `SELECT 'tpch' AS name, ${quoteLiteral(channel)} AS channel,
        'dbdcx/dbdcx-tpch' AS repository, ${quoteLiteral(version)} AS version, ${quoteLiteral(commit)} AS commit,
        '0.3.0' AS contract, 'TPC-H' AS title, 'The tables of TPC-H' AS description,
        TIMESTAMPTZ '2026-12-01 00:00:00+00' AS published, ${quoteLiteral(JSON.stringify(TPCH_FUNCTIONS))} AS functions,
        '[]' AS settings, '[]' AS examples, ${quoteLiteral(file(channel, commit))} AS wasm32_wasip1_file,
        ${quoteLiteral(sha256)} AS wasm32_wasip1_sha256, ${wasm.byteLength}::BIGINT AS wasm32_wasip1_size`;
    const files = new Map<string, Uint8Array>([
        ['dbdcx-extensions.parquet', await parquet(database, `SELECT 'tpch' AS name, 'main' AS channel,
            'dbdcx/dbdcx-tpch' AS repository, '0.0.1' AS version, ${quoteLiteral(MAIN_COMMIT)} AS commit, 'TPC-H' AS title,
            'The tables of TPC-H' AS description, 2::INTEGER AS versions, TIMESTAMPTZ '2026-12-01 00:00:00+00' AS published`)],
        ['extensions/tpch/dbdcx-extension-versions.parquet', await parquet(database,
            `${build('main', '0.0.1', MAIN_COMMIT)} UNION ALL ${build('release', '0.0.2', RELEASE_COMMIT)}`)],
        [file('main', MAIN_COMMIT), wasm],
        [file('release', RELEASE_COMMIT), wasm],
    ]);
    const server = createServer((request, response) => {
        const body = files.get(new URL(request.url ?? '/', 'http://localhost').pathname.slice(1));
        if (body == null) response.writeHead(404).end();
        else response.writeHead(200, { 'Content-Length': body.byteLength }).end(body);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, server };
}

/// The count of the rows of a query
async function count(connection: EmbeddedConnection, query: string): Promise<number> {
    return Number((await connection.query(`SELECT count(*) AS n FROM ${query}`)).getChild('n')?.get(0));
}

describe('the extensions of the embedded Hyper', () => {
    let core: DashQL;
    let database: HyperDB;
    let registry: string;
    let server: Server;
    let resolver: ExtensionResolver;
    let wasm: Uint8Array<ArrayBuffer>;
    let sha256: string;

    beforeAll(async () => {
        core = await DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED });
        database = await openTestHyperDB('extensions');
        ({ url: registry, server } = await serveRegistry(database));
        wasm = new Uint8Array(await readFile(tpchWasm()));
        sha256 = createHash('sha256').update(wasm).digest('hex');
        resolver = {
            core,
            database,
            httpClient: new WebHttpClient(),
            readFile: async path => {
                if (path !== '/mnt/external/tpch.wasm') throw new Error(`no file at ${path}`);
                return new Blob([wasm]);
            },
        };
    });
    afterAll(async () => {
        await database?.terminate();
        server?.close();
    });

    /// What the command `\extension install` installs for its arguments
    const source = (...args: string[]): ExtensionSource => {
        const command = core.parseExtensionCommand(['install', ...args]);
        if (command.kind !== 'install') throw new Error(`no install: ${command.kind}`);
        return command.source;
    };
    const resolve = (source: ExtensionSource) => resolveExtension(source, resolver);
    /// An extension of the registry of the test by its name, like one of the community registry
    const named = (name: string): ExtensionSource => {
        const directory = (source(name) as { directory: ExtensionDirectory }).directory;
        const local = (url: string) => url.replace('https://extensions.dbdc.studio/', registry);
        return { kind: 'directory', directory: { ...directory, url: local(directory.url), indexUrl: local(directory.indexUrl), listUrl: local(directory.listUrl!) } };
    };

    it('installs and drops tpch on a session', async () => {
        const connection = await database.connect();
        const other = await database.connect();
        try {
            const artifact = await resolve(named('tpch'));
            expect(artifact).toMatchObject({ name: 'tpch', version: '0.0.5', source: 'release', sha256 });
            expect(artifact.functions.map(fn => fn.name).sort()).toEqual(TPCH_FUNCTIONS.map(fn => fn.name));
            const installed = await connection.installExtension(artifact, []);
            expect(artifact.functions.find(fn => fn.name === 'tpch_nation')).toMatchObject({
                description: expect.stringContaining('nation'),
                parameters: [
                    { name: 'sf', dataType: 'double precision', optional: false },
                    { name: 'children', dataType: 'integer', optional: true },
                    { name: 'step', dataType: 'integer', optional: true },
                ],
                returns: 'table',
            });
            expect(installed.functions.map(fn => fn.name)).toEqual(artifact.functions.map(fn => fn.name));
            expect(installed.declarations).toEqual(artifact.functions);
            expect(installed).toMatchObject({ name: 'tpch', version: '0.0.5', source: 'release', sha256 });
            expect(installed.functions[2]).toEqual({
                name: 'tpch_nation',
                arguments: '"sf" double precision, "children" integer DEFAULT NULL, "step" integer DEFAULT NULL',
                returns: 'TABLE',
                signature: '"tpch_nation"("sf" double precision, "children" integer, "step" integer)',
            });
            expect(connection.extensions()).toEqual([installed]);
            expect(await count(connection, 'tpch_nation(1)')).toBe(25);
            // The line items of a scale factor come from as many workers as the engine runs
            expect(await count(connection, 'tpch_lineitem(0.01)')).toBe(60175);

            // Another session doesn't have it
            await expect(connection.installExtension(artifact, [])).rejects.toThrow('tpch is already installed');
            expect(other.extensions()).toEqual([]);
            await expect(count(other, 'tpch_nation(1)')).rejects.toThrow('is not a table function');

            // A drop also drops what a statement left of it
            await connection.query('DROP FUNCTION "tpch_region"("sf" double precision, "children" integer, "step" integer)');
            await connection.dropExtension('tpch');
            expect(connection.extensions()).toEqual([]);
            await expect(count(connection, 'tpch_nation(1)')).rejects.toThrow('is not a table function');
            await expect(connection.dropExtension('tpch')).rejects.toThrow('tpch is not installed');
        } finally {
            await other.close();
            await connection.close();
        }
    });

    it('installs nothing in a transaction and leaves nothing of an install that fails', async () => {
        const connection = await database.connect();
        try {
            const artifact = await resolve(source('file:./tpch.wasm'));
            const transaction = 'finish the current transaction before installing an extension';
            await connection.query('BEGIN');
            await expect(connection.installExtension(artifact, [])).rejects.toThrow(transaction);
            await expect(connection.query('SELECT missing')).rejects.toThrow();
            await expect(connection.installExtension(artifact, [])).rejects.toThrow(transaction);
            await connection.query('ROLLBACK');

            // The functions that it created before one that exists already go again
            const { functions } = await connection.installExtension(artifact, []);
            for (const fn of functions.slice(0, -1)) await connection.query(`DROP FUNCTION ${fn.signature}`);
            await expect(connection.installExtension({ ...artifact, name: 'other' }, [])).rejects.toThrow('already exists');
            expect(connection.extensions().map(extension => extension.name)).toEqual(['tpch']);
            await expect(connection.query(`DROP FUNCTION ${functions[0].signature}`)).rejects.toThrow();
        } finally {
            await connection.close();
        }
    });

    it('declares the functions with the origins of the install', async () => {
        const connection = await database.connect();
        try {
            const artifact = await resolve(source('file:./tpch.wasm'));
            // Hyper checks the origins of a declaration, so one with a path shows that they reach it
            await expect(connection.installExtension(artifact, ['https://x.org/path'])).rejects.toThrow('invalid WebAssembly function definition');
            expect(connection.extensions()).toEqual([]);

            // An install without origins allows every origin
            const unrestricted = core.parseExtensionCommand(['install', 'tpch']);
            if (unrestricted.kind !== 'install') throw new Error(`no install: ${unrestricted.kind}`);
            expect(unrestricted.allowedOrigins).toEqual(['*']);
            await connection.installExtension(artifact, unrestricted.allowedOrigins);
            await connection.dropExtension('tpch');

            // It takes every form of an origin that the command accepts
            const origins = ['https://my-org_a.x.org', 'https://x.org:8443', 'http://localhost:8080', 'https://[::1]:8443'];
            const command = core.parseExtensionCommand(['install', 'tpch', ...origins.flatMap(origin => ['--allow-origin', origin])]);
            if (command.kind !== 'install') throw new Error(`no install: ${command.kind}`);
            expect(command.allowedOrigins).toEqual(origins);
            await connection.installExtension(artifact, command.allowedOrigins);
            expect(await count(connection, 'tpch_nation(1)')).toBe(25);
        } finally {
            await connection.close();
        }
    });

    it('finds the builds of a directory', async () => {
        const directory = `${registry}extensions/tpch`;
        for (const [args, channel] of [[[directory], 'release'], [[`${directory}/`, 'main'], 'main']] as const) {
            expect(await resolve(source(...args))).toMatchObject({ name: 'tpch', source: channel, sha256 });
        }
        await expect(resolve(source(`${registry}extensions/nope`))).rejects.toThrow(
            `could not read ${registry}extensions/nope/dbdcx-extension-versions.parquet (HTTP 404); to install a single build, link its .wasm file`);
        await expect(resolve(named('nope'))).rejects.toThrow('The registry has no extension nope');
    });

    it('finds a component by its URL and in a file', async () => {
        const url = `${registry}extensions/tpch/main/${MAIN_COMMIT}/tpch-wasm32-wasip1.wasm`;
        for (const arg of [url, `${url}#sha256=${sha256}`]) {
            const artifact = await resolve(source(arg));
            expect(artifact).toMatchObject({ name: 'tpch', version: '0.0.5', source: 'url', sha256 });
            expect(artifact.file.size).toBe(wasm.byteLength);
        }
        await expect(resolve(source(`${url}#sha256=${'0'.repeat(64)}`))).rejects.toThrow(`extension SHA-256 ${sha256} does not match #sha256=`);
        await expect(resolve(source(`${registry}nope.wasm`))).rejects.toThrow(`could not download ${registry}nope.wasm (HTTP 404)`);

        expect(await resolve(source('file:./tpch.wasm'))).toMatchObject({ name: 'tpch', version: '0.0.5', source: 'file', sha256 });
        await expect(resolve(source('file:nope.wasm'))).rejects.toThrow('no file at /mnt/external/nope.wasm');
    });
});
