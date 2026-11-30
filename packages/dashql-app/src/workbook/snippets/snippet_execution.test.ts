import * as dashql from '@akohn/dashql';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRuntime } from '@akohn/dashql/runtime';
import { TASK_UPDATE_SCHEDULER } from '@akohn/dashql/runtime/store/update_scheduler';
import { TestLogger } from '@akohn/dashql/platform/testing/test_logger';
import { getTestHyperDBClient, testDatabasePath } from '../../tests/hyperdb_test_client.js';
import { HyperDB, type HyperDBClient, type HyperDBConnection } from '@akohn/dashql/platform/hyperdb/hyperdb_wasm';
import { HyperDB as HyperDBEngine } from 'hyperdb-wasm';
import { ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import { SNIPPET_DATASETS_FOLDER } from './snippet.js';
import { bundledSnippetFiles, getBundledSnippets, snippetText, type SnippetRegistry } from './snippet_registry.js';
import { quoteIdentifier } from '@akohn/dashql/platform/utils/sql_quote';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;

/// The root folder of the Hyper snippets
const HYPER_ROOT = 'hyper/';

/// The ids of the bundled Hyper snippets but the datasets, from their paths, the tests are registered before the core
/// that parses them is there
const RECIPE_IDS = Object.keys(bundledSnippetFiles())
    .filter(path => path.startsWith(HYPER_ROOT) && !path.startsWith(`${HYPER_ROOT}${SNIPPET_DATASETS_FOLDER}/`))
    .map(path => path.slice(HYPER_ROOT.length, -'.sql'.length))
    .sort();

describe('Snippet execution', () => {
    let core: dashql.DashQL;
    let client: HyperDBClient;
    let sharedClient = false;
    let database: HyperDB | null = null;
    let connection: HyperDBConnection | null = null;
    let registry: SnippetRegistry;
    let runtime: ReturnType<typeof createRuntime> | null = null;

    beforeAll(async () => {
        core = await dashql.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED });
        ({ client, shared: sharedClient } = await getTestHyperDBClient());
        const id = crypto.randomUUID();
        database = await HyperDB.create(new HyperDBEngine(client), {
            computeDatabasePath: await testDatabasePath(`dashql-snippets-compute-${id}.hyper`),
            defaultDatabasePath: await testDatabasePath(`dashql-snippets-${id}.hyper`),
            terminateEngine: false,
        });
        connection = await database.connect();
        registry = getBundledSnippets(core);
        // The tasks of the analysis run in the core
        runtime = createRuntime({ logger: new TestLogger(), scheduler: TASK_UPDATE_SCHEDULER, core, computeDatabase: async () => database! });
    }, 60_000);

    afterAll(async () => {
        await runtime?.destroy();
        // The last detach writes every table of the database, the results of all snippets and their analyses. They can go
        // first. Only for speed, a table that stays behind is written.
        const tables = await connection?.query(`
            SELECT c.relname AS name
            FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind = 'r' AND n.nspname = 'public'
        `).catch(() => null);
        for (const { name } of tables ?? []) {
            await connection!.execute(`DROP TABLE ${quoteIdentifier(String(name))}`).catch(() => {});
        }
        await connection?.close();
        await database?.terminate();
        if (!sharedClient) await client?.terminate();
    });

    it('has a test for every Hyper snippet', () => {
        expect(RECIPE_IDS.length).toBeGreaterThan(0);
        const recipes = registry.snippets.filter(snippet => snippet.category !== SNIPPET_DATASETS_FOLDER
            && snippet.connectors.includes(ConnectorType.HYPER));
        expect(recipes.map(recipe => recipe.id).sort()).toEqual(RECIPE_IDS);
    });

    // The datasets load data over the network, the other snippets bring their own data.
    // Like the query executor, every result is then analyzed in the compute database.
    for (const [index, id] of RECIPE_IDS.entries()) {
        it(`runs the Hyper snippet ${id} with its own data in Hyper`, async () => {
            const text = snippetText(registry.byId.get(id)!, ConnectorType.HYPER);
            const result = await connection!.query(text);
            expect(result.numRows).toBeGreaterThan(0);
            await runtime!.analyzeTable(index, result);
        });
    }
});
