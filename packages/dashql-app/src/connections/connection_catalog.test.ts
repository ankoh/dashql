import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as core from '@akohn/dashql';

import { catalogRows, catalogTableCount, type IsCatalogRowExpanded } from './connection_catalog.js';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;
let dql: core.DashQL;
beforeAll(async () => { dql = await core.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED }); });

describe('the rows of a catalog', () => {
    const owned: { destroy(): void }[] = [];
    afterEach(() => { while (owned.length > 0) owned.pop()!.destroy(); });

    /// A catalog with the declarations of a script
    function catalogOf(text: string): core.DashQLCatalog {
        const catalog = dql.createCatalog();
        const script = dql.createScript(catalog);
        owned.push(catalog, script);
        script.replaceText(text);
        script.analyze();
        catalog.loadScript(script, core.buffers.catalog.CatalogLayer.SESSION);
        return catalog;
    }
    const rows = (flat: core.DashQLFlatCatalog, isExpanded: IsCatalogRowExpanded) =>
        catalogRows(flat.read(), isExpanded).map(row => `${'  '.repeat(row.depth)}${row.name} ${row.count}`);
    const TABLES = `
        create table hive.sales.orders(id int, total int); create table hive.sales.customers(name text);
        create table hive.web.clicks(url text); create table loose(l int);
    `;

    it('leaves out what is below a collapsed row, and the tables without a schema', () => {
        const catalog = catalogOf(TABLES).flatten();
        expect(rows(catalog, () => false)).toEqual(['hive 3']);
        expect(rows(catalog, (_key, kind) => kind === 'database')).toEqual(['hive 3', '  sales 2', '  web 1']);
        expect(rows(catalog, key => key !== JSON.stringify(['hive', 'web'])))
            .toEqual(['hive 3', '  sales 2', '    customers 1', '    orders 2', '  web 1']);
        expect(catalogTableCount(catalog.read())).toBe(3);
    });

    it('names a table and keeps the keys of the rows when a table moves the ones after it', () => {
        const table = (text: string) => catalogRows(catalogOf(text).flatten().read(), () => true).find(row => row.name === 'orders')!;
        const before = table(TABLES);
        expect(before.relation).toEqual({ database: 'hive', schema: 'sales', table: 'orders' });
        expect(table(`${TABLES} create table hive.sales.accounts(id int);`).key).toBe(before.key);
    });

    it('shows the tables that match a filter', () => {
        const catalog = catalogOf(TABLES);
        expect(rows(catalog.flattenMatching('ORDER'), () => true)).toEqual(['hive 1', '  sales 1', '    orders 2']);
        expect(rows(catalog.flattenMatching('nothing'), () => true)).toEqual([]);
    });
});
