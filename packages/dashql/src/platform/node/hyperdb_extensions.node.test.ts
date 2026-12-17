import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import type { EmbeddedConnection } from '../embedded_database.js';
import { exportParquet } from '../hyperdb/hyperdb_parquet_export.js';
import type { HyperDB } from '../hyperdb/hyperdb_wasm.js';
import { quoteLiteral } from '../utils/sql_quote.js';
import { openTestHyperDB } from '../testing/test_hyperdb.js';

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
        '0.2.0' AS contract, 'TPC-H' AS title, 'The tables of TPC-H' AS description,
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
    it('installs, replaces and drops tpch on a session', async () => {
        const database = await openTestHyperDB('extensions');
        const { url: registry, server } = await serveRegistry(database);
        const connection = await database.connect();
        const other = await database.connect();
        try {
            const installed = await connection.installExtension('tpch', { channel: 'main', registry });
            expect(installed).toMatchObject({ name: 'tpch', channel: 'main', version: '0.0.1', commit: MAIN_COMMIT });
            expect(installed.functions[2]).toEqual({
                name: 'tpch_nation',
                arguments: '"sf" double precision, "children" integer DEFAULT NULL, "step" integer DEFAULT NULL',
                returns: 'TABLE',
                signature: '"tpch_nation"("sf" double precision, "children" integer, "step" integer)',
            });
            expect(await count(connection, 'tpch_nation(1)')).toBe(25);
            // The line items of a scale factor come from as many workers as the engine runs
            expect(await count(connection, 'tpch_lineitem(0.01)')).toBe(60175);

            // The same build again, another session doesn't have it
            await expect(connection.installExtension('tpch', { channel: 'main', registry })).rejects
                .toThrow('tpch 0.0.1 (main) is installed already');
            expect(other.extensions()).toEqual([]);
            await expect(count(other, 'tpch_nation(1)')).rejects.toThrow('is not a table function');

            // Another build replaces it
            await connection.installExtension('tpch', { registry });
            expect(connection.extensions().map(extension => `${extension.version} ${extension.channel}`)).toEqual(['0.0.2 release']);
            expect(await count(connection, 'tpch_region(1)')).toBe(5);

            // A drop also drops what a statement left of it
            await connection.query('DROP FUNCTION "tpch_region"("sf" double precision, "children" integer, "step" integer)');
            await connection.dropExtension('tpch');
            expect(connection.extensions()).toEqual([]);
            await expect(count(connection, 'tpch_nation(1)')).rejects.toThrow('is not a table function');
            await expect(connection.dropExtension('tpch')).rejects.toThrow('tpch is not installed');

            await expect(connection.installExtension('nope', { registry })).rejects
                .toThrow('The registry has no extension nope');
        } finally {
            await other.close();
            await connection.close();
            await database.terminate();
            server.close();
        }
    });
});
