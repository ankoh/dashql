import * as core from '@akohn/dashql';

import type { RelationNames } from '../app/router.js';

/// A row of the tree of a catalog: a database, a schema or a table
export interface CatalogRow {
    kind: 'database' | 'schema' | 'table';
    /// The names down to the row. Not the position in the flat catalog, which moves with a CREATE or DROP elsewhere: an
    /// expanded row stays expanded.
    key: string;
    name: string;
    depth: number;
    /// The tables of a database or a schema, the columns of a table
    count: number;
    /// Is a database or a schema expanded?
    expanded: boolean;
    /// The names of a table
    relation: RelationNames | null;
}

/// Is a database or a schema expanded? Asked with the number of schemas next to a schema.
export type IsCatalogRowExpanded = (key: string, kind: 'database' | 'schema', siblings: number) => boolean;

/// The rows of the tree of a catalog, the ones below a collapsed row are left out. A script declares unqualified tables
/// into a database and a schema without a name, the tree leaves these out.
export function catalogRows(reader: core.DashQLFlatCatalogReader, isExpanded: IsCatalogRowExpanded): CatalogRow[] {
    const catalog = reader.catalogReader;
    const rows: CatalogRow[] = [];
    forEachSchema(reader, schemasOfDatabase => {
        const { database, schemas } = schemasOfDatabase;
        const databaseKey = JSON.stringify([database]);
        const databaseExpanded = isExpanded(databaseKey, 'database', 1);
        rows.push({
            kind: 'database', key: databaseKey, name: database, depth: 0, relation: null, expanded: databaseExpanded,
            count: schemas.reduce((sum, schema) => sum + schema.tableCount, 0),
        });
        if (!databaseExpanded) return;
        for (const { schema, tableBegin, tableCount } of schemas) {
            const schemaKey = JSON.stringify([database, schema]);
            const schemaExpanded = isExpanded(schemaKey, 'schema', schemas.length);
            rows.push({ kind: 'schema', key: schemaKey, name: schema, depth: 1, relation: null, expanded: schemaExpanded, count: tableCount });
            if (!schemaExpanded) continue;
            const entry = new core.buffers.catalog.FlatCatalogEntry();
            for (let index = tableBegin; index < tableBegin + tableCount; ++index) {
                const value = catalog.tables(index, entry);
                if (value == null) continue;
                const table = reader.readName(value.nameId());
                const relation = { database, schema, table };
                rows.push({ kind: 'table', key: relationKey(relation), name: table, depth: 2, relation, expanded: false, count: value.childCount() });
            }
        }
    });
    return rows;
}

/// The key of a relation, the key of its row in the tree
export function relationKey(relation: RelationNames): string {
    return JSON.stringify([relation.database, relation.schema, relation.table]);
}

/// The number of tables that the tree of a catalog holds
export function catalogTableCount(reader: core.DashQLFlatCatalogReader): number {
    let count = 0;
    forEachSchema(reader, ({ schemas }) => {
        for (const schema of schemas) count += schema.tableCount;
    });
    return count;
}

interface SchemasOfDatabase {
    database: string;
    schemas: { schema: string; tableBegin: number; tableCount: number }[];
}

/// Read the databases and the schemas with a name
function forEachSchema(reader: core.DashQLFlatCatalogReader, visit: (schemas: SchemasOfDatabase) => void): void {
    const catalog = reader.catalogReader;
    for (let i = 0; i < catalog.databasesLength(); ++i) {
        const databaseEntry = catalog.databases(i)!;
        const database = reader.readName(databaseEntry.nameId());
        if (database.trim() === '') continue;
        const schemas: SchemasOfDatabase['schemas'] = [];
        for (let j = databaseEntry.childBegin(); j < databaseEntry.childBegin() + databaseEntry.childCount(); ++j) {
            const schemaEntry = catalog.schemas(j)!;
            const schema = reader.readName(schemaEntry.nameId());
            if (schema.trim() === '') continue;
            schemas.push({ schema, tableBegin: schemaEntry.childBegin(), tableCount: schemaEntry.childCount() });
        }
        visit({ database, schemas });
    }
}
