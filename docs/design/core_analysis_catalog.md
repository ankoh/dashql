# Analysis and Catalog

How the Rust core (`packages/dashql-core`)
analyzes scripts, publishes their declarations into a catalog, resolves names across catalog entries,
and decides when an analysis is stale. It covers the core types, the editor session on top of them,
the wasm boundary, and the way the app drives them.

## Overview

```
 text ──scan──▶ ScannedScript ──parse──▶ ParsedScript ──analyze(catalog)──▶ AnalyzedScript
                 Arc, immutable           Arc, immutable                      Arc, immutable
                                                                                   │
                                          load_script(analysis, layer) ◀───────────┘
                                                     │
 ┌───────────────────────────────── Catalog ─────────▼──────────────────────────────────┐
 │  current             Arc<CatalogSnapshot>            ← copied on write                │
 │  ids                 canonical database and schema ids, never reused                 │
 │ ┌───────────────────────────── CatalogSnapshot ─────────────────────────────────────┐ │
 │ │ entries             (CatalogEntryRef, CatalogLayer)                               │ │
 │ │                     scripts                         ← declarations of scripts     │ │
 │ │                     descriptor pools                ← schemas of connections      │ │
 │ │ global indexes      by layer, by schema, by (database, schema)                    │ │
 │ │ version             bumped when what other entries resolve against changes        │ │
 │ └───────────────────────────────────────────────────────────────────────────────────┘ │
 └───────────────────────────────────────────────────────────────────────────────────────┘
                                                     │
                     analyze(other script, catalog) ─┘  resolves names against the current
                                                        snapshot, except its own entry, and
                                                        keeps that snapshot
```

- Every stage produces an immutable snapshot behind an `Arc`. A later stage holds the earlier one
  (`AnalyzedScript.parsed`, `ParsedScript.scanned`), so one `Arc<AnalyzedScript>` keeps the whole
  pipeline of that text version alive.
- An analysis reads the catalog, but publishing is an explicit step of the owner
  (`Catalog::load_script`, `ScriptSession::load_into_catalog`). Analyzing never publishes.
- The catalog holds immutable entries. Publishing replaces an entry; nothing mutates a published
  entry in place.
- The catalog keeps only the declarations and names of a published script, never the analysis
  itself. Releasing an analysis frees its AST even while its declarations stay published.
- An analysis keeps the catalog snapshot it resolved against. Its catalog locations always refer to
  that snapshot, and it is current while the catalog's version is the snapshot's version.

## Identity

| Id | Type | Scope | Allocated by |
|---|---|---|---|
| Catalog id | `u64` | process | `NEXT_CATALOG_ID` on `Catalog::new` / `with_entry_ids`, carried by every snapshot. `load_scripts` rejects analyses of another catalog's snapshot (`CATALOG_MISMATCH`). |
| Catalog entry id | `CatalogEntryId = u32` | an `EntryIdSource` | `Catalog::allocate_entry_id`, from `INITIAL_ENTRY_ID = 1`. Catalogs that share a source never hand out the same id. The wasm module shares one source across all its catalogs (`ENTRY_IDS` in `dashql-core-bindings`). |
| Database id | `u32` | catalog | Reserved by name on first use, from `INITIAL_DATABASE_ID = 256`. Never reused. |
| Schema id | `u32` | catalog | Reserved by (database, schema) on first use, from `INITIAL_SCHEMA_ID = 65536`. Never reused. |
| Table / function id | `ExternalObjectId { origin, object }` | entry | `origin` is the declaring entry. `object` is reserved by (entry, qualified name, occurrence of the name in the entry), see below. |
| Column id | (table id, column id) | table | Reserved by (table, column name, occurrence of the name in the table). |
| Name id | `NameId = u32` | entry | Index in the name registry of the declaring script or descriptor. |

`QualifiedCatalogObjectId` (`catalog/ids.rs`) packs any of these into (type, u64, u32): database,
schema (database id, schema id), table (packed `ExternalObjectId`), column (packed table id, column
id), function. These are the ids the boundary exposes (semantic spans, cursor context, completion
candidates, flat catalog).

**Stable ids.** Table, function and column ids are keyed by name, not by position:
`Catalog::reserve_table_id`, `reserve_function_id` and `reserve_column_id` hand out the next id of
the entry (or table) for a name seen first, and the same id for a name seen before. A script keeps
the ids of its tables and columns while it is edited, also when a declaration is inserted in front of
them, and a connection descriptor keeps them when a refresh lists the tables in another order
(`catalog_test::declarations_keep_their_ids_when_the_script_moves_them`,
`catalog_descriptor_test::replaced_descriptors_keep_the_ids_of_their_tables`). A name declared twice
in one entry, e.g. after a DROP, is told apart by its occurrence. A fresh entry gets its ids in
declaration order, so they equal the positions until the entry is edited. The ids carry the declaring
entry; positions within the entry are `TableLoc` / `ColumnLoc` and are looked up by id through
`CatalogEntryData::tables_by_id` and `TableDeclaration::column_by_id`.

**Consequences**
- Ids are reserved through `&Catalog` (`RefCell<IdReservations>`), so analysis has a side effect on
  the catalog even though it borrows it immutably.
- Database and schema ids survive drops and `clear`. The table, function and column ids of an entry
  are released when the entry is dropped (`drop_script`, also for scripts that were analyzed but
  never published, and `drop_descriptor`); a later version gets its ids in declaration order again.
  `drop_script` leaves the ids of a descriptor pool that is published under the same entry id, the
  pool keeps them until `drop_descriptor`.
- While a script is typed, every intermediate name of a declared table reserves an id until the
  script is dropped.

## Catalog entries

```rust
pub enum CatalogEntryRef {
    Script(PublishedScript),          // the declarations and names of a published analysis
    Descriptor(Arc<DescriptorEntry>), // a schema imported from a CatalogDescriptor FlatBuffer
}

pub struct PublishedScript {
    pub catalog_id: u64,                // the catalog the script was analyzed against
    pub entry: Arc<CatalogEntryData>,   // shared with the analysis
    pub names: Arc<NameSearchIndex>,    // shared with the analysis
}
```

`AnalyzedScript::publication()` (or `From<Arc<AnalyzedScript>>`) produces the `PublishedScript`, so
`Catalog::load_script` accepts an analysis directly while the catalog module does not depend on the
analyzer.

Both kinds expose their declarations as one shared `Arc<CatalogEntryData>` (`catalog/entry.rs`):

| Field | Content |
|---|---|
| `database_references`, `schema_references` | The databases and schemas the entry declares into or references, with their canonical ids |
| `table_declarations` | `TableDeclaration`: object id, schema id, qualified name, columns (each with its column id and location), `is_view`, AST positions and the location of the name in the declaring script |
| `function_declarations` | `FunctionDeclaration`: object id, schema id, name, params, return type, aggregate flag, location of the name |
| `tables_by_id` | Table positions by the object part of the table id |
| `tables_by_qualified_name`, `tables_by_unqualified_name`, `tables_by_unqualified_schema` | Table lookups: exact, by name, by (schema, database) range |
| `table_columns_by_name` | Columns by name across all tables of the entry |
| `functions_by_*` | Function lookups |
| `functions_complete` | Are the functions all functions of the engine? Set from `CatalogDescriptor.functions_complete`, see [Function checks](#function-checks) |
| `catalog_version` | The catalog version the entry was created against |

Names are `Name { entry, id, text: Arc<str> }`. The text is shared, so a qualified name copied from
another entry stays valid without borrowing that entry's name registry.

**Script entries** are produced by the analyzer from `CREATE TABLE`, `CREATE TABLE AS`,
`CREATE VIEW`, `SELECT INTO` and `CREATE FUNCTION`. Derived tables (`AS SELECT`) get their columns
from the output columns of the defining scope. A column that is passed through keeps the type of its
source, other expressions have no type because the analyzer doesn't type expressions.

**Descriptor entries** (`catalog/descriptor.rs`) import a `CatalogDescriptor` FlatBuffer: validated
(`validate_descriptor`), then registered name by name. The relations of a connection are always a descriptor, built from
the rows of its metadata query, see [Catalog Updates](catalog_updates.md). They keep their bytes
(`DescriptorEntry.bytes`), a replacement with the same bytes changes nothing. Their tables carry
`catalog_version = version + 1`, the version they are published with. Script tables carry 0.

### Declaration locations

Tables, columns and functions of a script carry a `location`: the UTF-8 byte span of the declaration in the
script, the name of a table or function and the definition of a column. Derived columns (`CREATE TABLE AS`, views) have
no location. A descriptor has no script, so its declarations have no location either: `pack_catalog_descriptor` leaves
them out.

### Name search index

Completion searches names by substring. A `NameSearchIndex` holds the names of an entry (text,
tags, occurrences, the objects they declare) and, sorted on the first search (`OnceLock`), every
suffix of every name, case-insensitively, so a prefix search over the suffixes finds substring
matches. An analysis collects its names when it finishes and shares the index with the catalog
(`Arc`), so publishing doesn't copy it and an index sorted for completion in one script is reused
by the others.

## The catalog

```rust
pub struct Catalog {
    current: Arc<CatalogSnapshot>,
    ids: RefCell<IdReservations>,    // canonical ids, outlive snapshots
    entry_ids: EntryIdSource,
}

#[derive(Clone)]
pub struct CatalogSnapshot {
    id: u64,
    version: CatalogVersion,
    entries: HashMap<CatalogEntryId, (CatalogEntryRef, CatalogLayer)>,   // scripts and descriptor pools
    entries_ranked: BTreeSet<(CatalogLayer, CatalogEntryId)>,
    entries_by_qualified_schema: BTreeMap<(db, schema, CatalogLayer, CatalogEntryId), SchemaEntryInfo>,
    entries_by_schema: BTreeMap<(schema, CatalogLayer, CatalogEntryId), SchemaEntryInfo>,
    databases: BTreeMap<db, Arc<DatabaseDeclaration>>,
    schemas: BTreeMap<(db, schema), Arc<SchemaDeclaration>>,
    absent_relations: Vec<QualifiedKey>,   // reported as gone by the connection
    capabilities: Capabilities,            // the extensions of SQL that the scripts may use
}
```

All reads (resolution, lookups, `flatten`, `describe_entries`) are methods of `CatalogSnapshot`;
`Catalog` derefs to its current snapshot. Modifications go through `DerefMut`, which is
`Arc::make_mut`: the first modification copies the snapshot if an analysis still holds it, so a
published snapshot never changes. The copy clones the maps of entry `Arc`s, O(entries + schemas).
`CatalogSnapshot` and `AnalyzedScript` are `Send + Sync`.

`Catalog::is_current(snapshot)` holds while the snapshot belongs to the catalog and has its version.

**Layers.** Every entry is published in a `CatalogLayer`. Names resolve in this order, in
resolution and in `flatten`, and within a layer against the entry with the older (smaller) entry id:

| Layer | Content | Published by |
|---|---|---|
| `CONNECTION` | What the connection reports | Catalog updates and restored files and functions through batches (the catalog loader and the restore of `dashql-core-runtime`) |
| `SESSION` | The declarations of the scripts of a session | `ScriptSession::load_into_catalog`; in JS `loadIntoCatalog()` takes no layer |

The connection is the source of truth: the connection layer only holds what the connection reported,
and it wins over the declarations of other scripts. Those fill in what it doesn't have, such as the
tables of a script that hasn't run yet (`catalog_descriptor_test::the_connection_shadows_session_scripts_whatever_their_entry_ids`,
`session_scripts_fill_in_the_relations_the_connection_does_not_have`). A script resolves its own declarations first,
also when the connection has the name
(`a_script_resolves_its_own_declarations_first`).
`CatalogLayer` is a FlatBuffers enum; publishing rejects other values, and the JS wrapper checks
them before the bindings would wrap them into a byte.

### Operations and versions

`version` starts at 1. It is the invalidation signal for everything that resolved against the
catalog, so it only moves when what other entries resolve against may have changed.

| Operation | Effect | Version |
|---|---|---|
| `load_script` / `load_scripts` | Publish analyses atomically. Validates catalog id, entry id collisions and canonical ids (`CATALOG_ID_OUT_OF_SYNC`). | **Unchanged** if every analysis replaces a published script in the same layer and `CatalogEntryData::same_declarations`; the entries are swapped in place. Otherwise +1 and all indexes are rebuilt. |
| `drop_script` | Remove a script entry, all indexes are rebuilt. | +1 if the entry existed |
| `replace_descriptor` | Import descriptor bytes and publish them. | **Unchanged** if the entry holds the same bytes in the same layer. Otherwise +1. |
| `replace_tables` | Unpack a descriptor, update tables by name, replace it, remember relations that are gone. | As `replace_descriptor`. **Unchanged** if the update leaves the tables and the relations that are gone as they are. |
| `drop_descriptor` | Remove a descriptor. | +1 if it existed |
| `clear` | Remove all entries (id reservations stay). | +1 |
| `set_capabilities` | Choose the extensions of SQL that the scripts may use, see [Capabilities](capabilities.md). | +1 if they changed |

`same_declarations` compares what other entries resolve against: the ids and names of databases,
schemas, tables, columns and functions, plus column order, function params and return types. It
ignores AST positions, source locations and name ids. Tables also compare `is_view` and their
`catalog_version`. So typing in a query of a script that also declares
tables republishes without a version bump, while adding a column, renaming a table or changing the layer
bumps it. Other scripts read the locations for the declaration under the cursor: an analysis that is
current reads them from the catalog, its snapshot holds the locations of the earlier publish.

A rebuilding publish stages new maps and swaps them in at the end, so a failed publish leaves the
catalog unchanged.

### Resolution

`CatalogSnapshot::resolve_table(name, ignore_entry, out, limit)` (`catalog/mod.rs`):

| Name | Strategy |
|---|---|
| `db.schema.table` | Exact lookup in the entries of (db, schema), in resolution order. |
| `schema.table` | Entries that populate the schema in any database, in resolution order. |
| `table` | All entries in resolution order, by unqualified name. |

`ignore_entry` is the analyzing script's own entry id: a script resolves its own declarations from
its in-progress analysis, never from its published version. Further matches up to `limit` of the first
layer that has a match are kept as alternatives for ambiguity errors, the layers don't compete. A name
without a database is never an exact lookup: `create table t` of a script has no qualification and would
hit `t` directly, ahead of the `db.schema.t` of the connection.

`CatalogSnapshot::resolve_function(name, ignore_entry, out, limit)` resolves a function name the same way, through
`functions_by_qualified_name` and `functions_by_unqualified_name` of every entry in resolution order, the matches of
the first layer that has one. A name with a database is exact, one with a schema matches that schema of any database,
and a bare name matches every schema: DashQL has no search path. The analyzer resolves the declarations of the script
first (`AnalysisState::resolve_function`).

## Analysis

`analyze(parsed, catalog)` (`analyzer/mod.rs`) runs four passes over the post-order AST, interleaved
in morsels of 1024 nodes so that expression ids come out in a fixed order. The visualizations are
built after the scan:

| # | Pass | Output |
|---|---|---|
| 1 | Name resolution (`name_resolution.rs`) | Scopes, table and column references, declarations, inferred schemas |
| 2 | Function calls (`function_calls.rs`) | Function call expressions and their arguments |
| 3 | Constant propagation (`constants.rs`) | Constant expression roots, the constants that are no operand of another constant (`-1` is one) |
| 4 | Parameters (`parameters.rs`) | `parameters`, sorted by their position in the text, a scalar parameter with the structured type of its cast (`sql_types.rs`) |
| - | Visualizations (`vis_tags.rs`, after the scan) | `VisualizationSpec`s of the `@vis` tags of queries, `flow` of the first `@flow` tag |
| - | Inputs (`param_tags.rs`, after the scan) | `inputs`, the first `@param :name = <literal>` tag of every name, the literal read by `sql_literal` (see `workbook_inputs.md`) |
| - | Transactions (`transactions.rs`, after the scan) | `transactions`, the statements that begin and end every transaction of the script, see below |
| - | Function checks (`function_checks.rs`, after the scan) | Errors of function calls that fail before they run, see [Function checks](#function-checks) |

A transaction begins and ends in one script: the scripts in between may run on other connections, in another order
or not at all, and a run of one script would leave its transaction open. `transactions.rs` flags every transaction
control statement without its counterpart in the script as `UNMATCHED_TRANSACTION_CONTROL`: a BEGIN or START
TRANSACTION that the script doesn't end, a COMMIT, END, ROLLBACK, ABORT or PREPARE TRANSACTION without an open
transaction, a second BEGIN in an open transaction, a SAVEPOINT outside of a transaction, and a RELEASE or ROLLBACK TO
of a savepoint that the transaction doesn't hold (a RELEASE drops the later savepoints too, a ROLLBACK TO keeps the
savepoint). COMMIT PREPARED and ROLLBACK PREPARED finish a transaction that was handed over and stand alone. A script
with syntax errors is not checked, a statement that doesn't parse may be the counterpart. A transaction that the
script doesn't end lasts until its end, the planner makes every statement of a transaction a barrier
(`planner_dependencies.md`).

`analyze_with(parsed, catalog, table_parameters)` also takes the `TableParameters` of the session
(`table_parameters.rs`): the output columns of its single-SELECT scripts and of its attachments, declared as the tables of the
reserved entry `TABLE_PARAMETERS_ENTRY_ID`, which named table parameters read (see `script_references.md`).
`analyze` passes none.

All passes share `AnalysisState` (`analyzer/state.rs`): the parsed script, the catalog, the name
texts, the output `AnalyzedScript`, and `expression_index` (AST node → expression), through which
later passes find what earlier ones produced. The output is a set of flat arenas indexed by `u32`
ids (`expressions`, `table_references`, `name_scopes`, `function_arguments`, …) with id-based links
between them.

### Name resolution

During the AST scan the pass collects table refs, column refs, result targets, CTEs and column
definitions per node and merges them upward. At scope roots (`SELECT`, `CREATE`, `INSERT`, `DELETE`, `UPDATE`,
`MERGE`) it
creates a `NameScope` and links it to its parent. Declarations are registered as they are visited:
`register_schema` reserves the database and schema ids and adds the references to the script's own
`CatalogEntryData`.

`finish` then:
1. indexes the script's declarations (`index_declarations`)
2. resolves names statement by statement, the roots stable-sorted by their statement, in two sweeps over
   the scope tree: bottom-up (tables against CTEs, the script and the catalog; columns against the
   tables and child outputs of the scope), top-down (correlated references from parent scopes). After
   the statements of a declaration, it materializes the tables of `CREATE TABLE AS`, `CREATE VIEW` and
   `SELECT INTO` from the output columns of their defining scopes and applies their pending `ALTER`s,
   so that later statements read their columns
3. resolves the remaining unresolved columns against the unresolved tables
4. assigns statement ids
5. solves schema inference: columns referenced on tables that are not in the catalog become
   `InferredTableSchema`s with a confidence. The `USING` columns of a join are columns of both of its inputs: an input
   without a FROM item that has the column gives it to its unresolved FROM item, or to one of them. An unqualified
   reference of a `USING` column belongs to the first input of the join.
6. binds explicit INSERT target columns

Results:

```rust
enum ReferencedTable { Table(TableLoc), Cte(CteLoc), Subquery(ScopeId), Unresolved(..) }
enum ColumnResolution { Unresolved, TableColumn(ColumnLoc), ScopeColumn { scope, column }, WholeRow }
```

`TableLoc { entry, index }` and `ColumnLoc { table, column }` point into the declarations of an
entry: the script itself or any catalog entry.

A table reference keeps its resolution on its `RelationExpression`: `resolved_table` (catalog ids) for a table of the
script, a catalog entry or a table parameter, `resolved_cte` (a `CteLoc`) for a read of a CTE. Only an unqualified name
reads a CTE, as in PostgreSQL. A column reference keeps `resolved_source`, the AST node of the FROM item it reads (a
table reference or a derived table), none for an output column of its own scope. `WholeRow` is the whole row of the
FROM item at `resolved_source`, it has no column ids. The packed buffers name the kind of
a table reference (`TableResolutionType` on a `TableReference`) and whether a column reference resolved (`resolved` on
a `ColumnRefExpression`).

The rules follow PostgreSQL and Hyper:

- **CTEs** match unqualified table names only: `s.k` never names the CTE `k`. A name that one WITH clause defines
  twice is a `DUPLICATE_TABLE_ALIAS` (PostgreSQL's `duplicate_alias`), the first definition stays.
- **FROM items without alias** are named by their table, but keyed by the qualified name:
  `from s1.k, s2.k` is legal, and `k.a` looks into both. The same table twice, or the same alias twice,
  is a `DUPLICATE_TABLE_ALIAS`, unless an aliased join hides one of them.
- **Qualified column refs** try the longest qualifier first: `db.s.t.c`, `s.t.c`, `t.c`. A qualifier
  that names a FROM item binds the ref to it, even if the item has no such column: the parent scopes
  aren't searched, the ref stays unresolved, and schema inference gives the column to that item. A qualifier that
  names a FROM item that the column ref doesn't see, of a clause that restricts them or after a lateral FROM item, is
  an `INVALID_FROM_CLAUSE_REFERENCE` (PostgreSQL's invalid reference to a FROM-clause entry), its column is not
  inferred. A derived table without `LATERAL` and a CTE see no FROM items of their parent, a qualifier of one stays
  unresolved without an error.
- **Join conditions** see the FROM items inside their join only, also from their subqueries
  (`SourceVisibility::Within` of the join, published in `NameScope::clauses`): `t join u on u.a = v.id, v` and
  `v, t join u on u.a = v.id` are an `INVALID_FROM_CLAUSE_REFERENCE`, as in PostgreSQL.
- **Whole rows**: an unqualified name that no column has, also none of a parent scope, but that names a FROM item reads
  the whole row of the item (`ColumnResolution::WholeRow`), as in PostgreSQL: `select t from t`. A FROM item with an
  unknown schema may have the column, its column is inferred. `t.` with a trailing dot is a qualifier still.
- **Output names in ORDER BY, DISTINCT ON and GROUP BY**: a bare name of an item of ORDER BY or DISTINCT ON reads the
  output column of the name before a column of a FROM item, a bare name of an item of GROUP BY, also inside ROLLUP,
  CUBE and GROUPING SETS, only if no FROM item has the column (PostgreSQL's `findTargetlistEntrySQL92`). A name of
  several output columns is a `COLUMN_REF_AMBIGUOUS` (PostgreSQL's
  `ORDER BY "a" is ambiguous`) if they read different values: `select a, b as a from t order by a`, but not
  `select a, t.a from t order by a`. Column refs are the same through the same column of the same FROM item, other
  expressions if their texts are. The column ref stays unresolved.
- **Script tables** resolve to the last declaration of the name before the referencing statement. An
  `ALTER` declares a new version, see `catalog_updates.md`. A statement before all declarations of the name, also the
  declaring statement itself, reads the table of the catalog, or an unresolved one. A `DROP` or a rename of a table
  of the script removes the name for the statements after it: they read an unresolved table, not the catalog. A `DROP`
  of a table that only the catalog has changes nothing, like an `ALTER` of one. An `EXPLAIN` that runs a
  `CREATE TABLE AS` (`analyze`) declares the table, as for the relations that it touches, other `EXPLAIN`s declare
  nothing.
- **Columns of `CREATE TABLE`** keep their declaration order, column aliases rename by position. The scope of the
  statement has the table as its FROM item, the `CHECK` constraints and generated columns read its columns.
- **Output columns** of a derived table keep their positions: unnamed outputs are named as PostgreSQL
  does, by the function name or `?column?`. A column ref is named by its last name: `s.t.a` by the column `a`, the
  field access `o.product.name` by the field `name`. Column aliases rename the leading columns, of a derived
  table, a table and a CTE alike. A derived table has the columns of its own result targets, never those
  of an expression subquery.
- **DML targets** are table references with the role `Write`: the target of INSERT, DELETE, UPDATE and MERGE. The
  FROM items of UPDATE, the USING items of DELETE and the source of MERGE are read. They don't see the target, also
  not laterally, as in PostgreSQL: neither their column refs, the conditions of their joins (a clause
  `SourceVisibility::Except` of the target around the read relations), nor a function in FROM and a lateral derived
  table among them (`BeforeExcept`). The conditions, the values and
  RETURNING of UPDATE, DELETE and MERGE see the target and the read relations, its `*` lists the columns of the target
  first, then those of the read relations; the source of INSERT sees no target.
  A `WHEN NOT MATCHED [BY TARGET]` clause of MERGE sees the source only, a `WHEN NOT MATCHED BY SOURCE` clause the
  target only, also from its subqueries (`SourceVisibility::Except` and `Only` of the target), `t.b` of the relation
  that a clause doesn't see is an invalid reference to a FROM-clause entry. The scope publishes
  these clauses in `NameScope::clauses`, and `NameScope::visibility_at` names what a node in them sees, the innermost
  clause around the node decides: name resolution and completion read the FROM items of a column ref there.
  The columns that UPDATE and MERGE write, the SET targets and the INSERT columns of MERGE, are column refs that bind
  to the target only, also when a read relation has a column of the same name; the column of a target that the
  catalog doesn't know is inferred for it. The explicit columns of INSERT bind to its target after resolution.
  `ON CONFLICT` of INSERT binds the columns of its conflict target and the SET targets of `DO UPDATE` like the written
  columns of UPDATE. `DO UPDATE` adds `excluded`, the row proposed for insertion, as a FROM item of the INSERT scope
  with the table of the target (its AST node is the `OBJECT_SQL_INSERT_ON_CONFLICT`), and only the values and the
  condition of `DO UPDATE` and their subqueries see it (the INSERT is a clause `SourceVisibility::Except` of
  `excluded`, the values and the condition of `DO UPDATE` are clauses inside of it that see all): an unqualified
  column of both is ambiguous there, as in PostgreSQL, RETURNING and the index predicate don't see `excluded`,
  `excluded.a` and `excluded.*` are invalid references there, and `RETURNING *` lists the columns of the target.
- **`*` over a join** lists the `USING` and `NATURAL` columns once, first, then the other columns of
  the left and the right side.
- **An aliased join**, `(t join u using (a)) as j`, names the join: outside of it, the alias hides the names of the
  FROM items inside it, `j.b` and an unqualified `b` read the columns of the join as `*` lists them, and the column
  aliases rename them. A `t.b` and a `t.*` outside of the join are an `INVALID_FROM_CLAUSE_REFERENCE` (PostgreSQL's invalid
  reference to a FROM-clause entry) that names the alias of the join, as is the alias of an aliased join nested in it,
  its column is not inferred. An ambiguous column of the join, `j.a`
  over `t join u on ...`, lists the columns inside the join as its candidates, `t.a, u.a`. A column ref inside the join, in its `ON`, sees the inner names. A FROM item outside of the join can take a
  name that the join hides, `(t join u on ...) as j, t`, inside of the join the inner `t` shadows it
  (`NameScope::named_sources`). The FROM items stay the
  sources of the scope, a column of the join resolves to the column of its FROM item. The scope publishes the join as
  a `ScopeJoin` in `NameScope::joins` with the columns of the join and the FROM item of each, and
  `NameScope::hiding_joins` names the joins that hide their FROM items from an AST node, for completion.
- **A function in FROM** is a FROM item named by its alias or its function, `ReferencedTable::Subquery` of a scope of
  its own at the table ref. The scope holds the column refs of the arguments and sees the FROM items before it, with or
  without `LATERAL`, as in PostgreSQL, in UPDATE, DELETE and MERGE without the target. Its columns are computed: those of a column definition list, or one named by the
  alias of a single function or by the function, more of them if the column aliases name more, then the ordinality.

### Function checks

`function_checks.rs` reports function calls that the engine would reject, so the editor underlines them before the
script runs. The planner makes a statement with an error a barrier, like every analyzer error.

**Nested aggregates** (`NESTED_AGGREGATE_CALL`, an error). An aggregate call inside of an aggregate call of the same
query fails on every engine: `string_agg(array_distinct(array_agg(x)), ',')`, also in the FILTER or the WITHIN GROUP
order of the outer call. The check walks the parents of every aggregate call up to the closest enclosing aggregate and
passes through scalar calls and other expressions. A SELECT ends the walk, a subquery aggregates on its own
(`sum((select count(*) from t))`), and so does a window function, which aggregates after the grouping
(`sum(count(*)) OVER ()`, `rank() OVER (ORDER BY sum(x))`). A call with OVER is never an aggregate. A call is one by
its WITHIN GROUP, by a short list of standard aggregates (`count`, `sum`, `array_agg`, `string_agg`, `listagg`,
`bool_and`, … and the common ones of Trino) when the name is bare or in `pg_catalog`, or when the script or the
catalog declares a function of that name as aggregate (`CREATE AGGREGATE`, `pg_proc` with `prokind = 'a'`). The list
covers connections without functions in the catalog, such as Trino. Every nested aggregate is reported at its closest
enclosing aggregate (`tests/snapshots/analyzer/aggregates.tpl.yaml`).

**Unknown functions** (`UNKNOWN_FUNCTION`, a warning). Scripts written for another engine call functions that the
engine of the connection doesn't have, `count_if(x > 0)` of Trino fails on Hyper with `function "count_if" does not
exist`. A catalog knows that only when it holds every function of its engine: a descriptor of the connection layer
with `functions_complete` (`CatalogSnapshot::functions_complete`). The catalog loader sets it for the functions of a
Hyper, from `pg_proc` or the bundled list of the embedded Hyper, see [Catalog Updates](catalog_updates.md#full-refreshes).
Trino reports no functions, Data 360 gets the bundled functions of the embedded Hyper, which aren't all of its own, and
a restored catalog doesn't know where its functions came from: these catalogs check nothing.

With the marker a call is unknown when `resolve_function` finds no declaration: not in the script, not in the
connection, not in a script of the session (`CREATE FUNCTION`). A bare name matches every schema, `tableau.date_diff`
needs the schema `tableau`. Calls with the syntax of a keyword (`KnownFunction`: `coalesce`, `current_date`, …) are not
checked, nor names with a database, the functions of an engine are the same in every database. Neither are the SQL
forms with the syntax of a call that no `pg_proc` lists, `greatest`, `least`, `grouping`, and the casts in the form of a
call, `int4(x)` or `text(x)`, which PostgreSQL and Hyper read as `CAST`. The warning is
`function count_if does not exist on the connection`, followed by what to write instead for a few functions of other
engines, if the catalog has the function of the alternative: `count_if` → `count(*) FILTER (WHERE …)`, `arbitrary` →
`any_value(…)`, `approx_percentile` → `percentile_cont(…) WITHIN GROUP (ORDER BY …)`, `approx_distinct` →
`approx_count_distinct(…)`, `array_join` → `array_to_string(…)`, `cardinality` → `array_length(…)`, `from_unixtime` →
`to_timestamp(…)` (`UNKNOWN_FUNCTION_HINTS`). A snapshot case marks its catalog script complete with
`catalog.functions_complete: true`, the harness publishes it as a descriptor with the marker
(`tests/snapshots/analyzer/unknown_functions.tpl.yaml`).

### The snapshot of an analysis

A `TableLoc` into another entry is only meaningful against that entry's declarations as they were
at analysis time. The catalog can replace or drop the entry later, so the analysis keeps the
snapshot it resolved against:

```rust
pub snapshot: Arc<CatalogSnapshot>
```

`AnalyzedScript::table(loc)` resolves through the script's own entry, then its `TableParameters`, then
the snapshot. Encoding
(`pack.rs`), the cursor and completion read the catalog only through it
(`catalog_test::analyses_keep_the_snapshot_they_resolved_against`). The snapshot also contains the
script's own published version, which the analysis ignores.

Snapshots and catalog entries hold **declarations and names only**, never analyses. An analysis
holds a snapshot; if snapshots held analyses, two scripts that reference each other and are
published in turn would form an unbounded chain A₃ → S₃ → B₂ → S₂ → A₂ → …, keeping every earlier
version of both alive. A snapshot owns no analysis, so the chain stops after one level
(`catalog_test::republished_scripts_do_not_retain_earlier_versions`,
`catalog_test::published_scripts_do_not_retain_their_analysis`).

### What an analysis records about the catalog

| Field | Use |
|---|---|
| `snapshot` | The declarations behind its cross-entry locations; its id and version decide whether the analysis is current and whether it may be published into a catalog |
| `entry.catalog_version` | The catalog version its own declarations were created against |
| Resolved ids in table and column refs | Exposed to the editor (semantic spans, cursor context) with `referenced_catalog_version` |

## Staleness

An analysis is current when nothing it read has changed. Three counters exist:

| Counter | Owner | Bumped by |
|---|---|---|
| `text_version: u64` | `Script` | Every committed text edit |
| `catalog.version: u32` | `Catalog` | See [Operations and versions](#operations-and-versions) |
| `state_revision: u64` | `ScriptSession` | Every committed change of text, selection or analysis; the editor reconciles by it |

`ScriptSession::is_analysis_current` (`script_session.rs`) requires:
- the parsed and scanned scripts of the analysis are the current ones (`Arc::ptr_eq` along the
  chain) and were scanned from the current text version
- `catalog.is_current(&analyzed.snapshot)`
- if the script has table parameters, the analysis holds the script's current `TableParameters`
  (`Script::table_parameters_current`, `Arc::ptr_eq`)

The planner applies the same catalog check per input (`planner/mod.rs`, "stale catalog analysis").

A publish with unchanged declarations copies the snapshot without bumping the version, so the
analyses of other scripts stay current. Their older snapshot declares the same objects at the same
positions as the current one, so their locations stay valid in both.

### Editing a published script

A text edit does **not** remove the script from the catalog. Other scripts keep resolving against
its last published declarations until the owner publishes the new analysis, and the analysis of the
edited script ignores its own entry (`ignore_entry` in resolution, own-id filter in completion,
own entry first in `AnalyzedScript::table`). With equal declarations, the republish leaves the version unchanged, and no other
analysis goes stale.

A publish that does bump the version makes the publishing script's own analysis stale too: its
snapshot is now older than the catalog. The next `analyze` re-analyzes it against the
new version, and republishing that analysis is a no-op. So the system converges after one extra
analysis per declaration change.

## Editor session

`ScriptSession` (`script_session.rs`) owns one `Script` but not its catalog. Every call that reads the
catalog takes it (`&Catalog`), publishing takes it mutably, and a session belongs to the catalog it was
created with (checked in debug builds). The core holds no shared catalog: the wasm module and the
tests pair the catalog with the session.

| Call | Catalog effect |
|---|---|
| `apply(catalog, event)` | None; analyzes if `event.analyze` or if a selection change meets a stale analysis |
| `analyze(catalog)` | None; re-analyzes if not current |
| `load_into_catalog(&mut catalog, layer)` | `load_script` of the analysis |
| `drop_from_catalog(&mut catalog)` | `drop_script` |
| `Drop` | None; the owner drops the script from the catalog |

The shell (`dashql_core_shell::ShellSession`) follows the same rule: calls that read the catalog take it.

Every update carries `catalog_revision` and `analysis_available`; the full projection (diagnostics,
syntax and semantic spans, cursor, annotations, statistics) is included only when the analysis is
current.

**Analysis versions.** A current analysis is identified by the text version and the catalog version
it was analyzed at. An `EditorEvent` names the version of the analysis the host holds
(`known_analysis`). If the analysis after the event has that version, the update sets
`analysis_omitted` and leaves out diagnostics, spans, annotations and statistics; the cursor state
and context are always included. `analyze` and the `replace_text` and `set_primary_cursor` shortcuts
always send the analysis. Syntax and semantic spans are FlatBuffers structs, so the lists pack
without a table per span. A new analysis of the same text against the same catalog version, e.g. with
other table parameters, has the version of the previous one: the workbook names the analysis of a
script by a serial instead and sets `known_analysis` only for an editor that holds it (see below).

Measured with `bench_session` (40 join queries, 1880 syntax and 400 semantic spans, UTF-16 offsets):

| Event | Time, packed | Update size |
|---|---|---|
| Cursor move, host holds the analysis | 1.4 µs | 288 B |
| Cursor move, analysis included | 49 µs | 67 KB |
| Typed character, of which analysis is about 370 µs | 425 µs | 67 KB |

For a resolved reference under the cursor, `primary_cursor_context` names the entry that declares the
table (`declaration_catalog_entry_id`) and, for a script, the declaration in it
(`declaration_location`: the column definition, else the table name). The span is in UTF-8 bytes of
that script, not in the offset unit of the session. A descriptor has no location
(`script_session_test::cursor_context_names_the_descriptor_that_declares_the_table`).

A named parameter under the cursor, `:min` or `from :orders`, is the `parameter` of the context: its name, whether it
is a scalar or a table (`ParameterKind`) and its span with the prefix, in the offset unit of the session. A cursor at
the end of the parameter is still on it. A scalar parameter is no reference, its context has the kind `NONE` and only
the parameter; positional parameters have none
(`script_session_test::projects_the_named_parameter_under_the_cursor`).

### Edit snapshots

The snapshots of `tests/snapshots/edits/` (`//packages/dashql-core:edits_snapshot_test`, encoder
`packages/dashql-snapshots/src/encode/edits.rs`) drive a session the way the editor does. A case names a catalog script, the
initial text and its steps:

```yaml
- name: example
  catalog: |
    create table customers (id int, name text);
  input: |
    create table sales (id int, amount int);
    select amount from sales;
  steps:
    - type: "select * from cu"   # one event per character, at the cursor or `at: start | end | {after: x} | {before: x}`
      complete: 3                # complete at the cursor after the step, with this limit
    - insert: "..."              # one event, like a paste
    - delete: "where "           # the only occurrence, or every one with `all: true`
    - replace: "sales"
      with: "revenue"
      all: true                  # every occurrence in one event, like a rename
    - cursor: {after: "from "}   # a move of the cursor
```

Every event is an `apply` with the changes in pre-change offsets, the cursor after them and `analyze` set, followed by
`load_into_catalog` into the session layer, like the workbook after an edit. The state after the initial text and after
each step records the text, the statements, the errors of the scanner, the parser and the analyzer, the tables, the
table and column refs, the parameters and the annotations (the parser and analyzer encoders), and the strategy and
candidate values of a requested completion.

The test also opens the final text in a new session, in one event with the same cursor, and requires the same parse,
analysis, completion at the cursor and editor update (without versions and statistics). The ids of the tables and
columns that the script declares are renumbered for that comparison: the catalog reserves an id by name and never
reuses it, so a table renamed in the session has a new id that the new session doesn't skip. A case whose sessions
differ otherwise names the reason in `known-divergence`, its test then requires the difference; no case does.

## Completion's view of the catalog

`Completion` (`completion.rs`) reads the script's analysis (its own name index, scopes, CTEs and
resolved references) and the analysis's snapshot (the name indexes and declarations of all other
entries, tables by schema). `ScriptView::catalog()` returns that snapshot, or the catalog's current
snapshot for a script without analysis. Every location completion handles, from the analysis or
from a name index, refers to the same snapshot.

The session refreshes an outdated analysis before it places the cursor, so editor completion sees
the current catalog. Completion on an outdated analysis through the `Script` API sees the catalog
as the analysis saw it.

## The relations of a connection

The relations of a connection are a descriptor entry that only holds what the connection reported. How it stays in line with
the connection, the statements it follows, the files on disk and when a full refresh runs is described in
[Catalog Updates](catalog_updates.md).

## Wasm boundary and app

**Ownership** (`packages/dashql-core-bindings/src/lib.rs`)
- The JS `Catalog` wraps a `SharedCatalog`, the only shared catalog of the Rust side. `Script`,
  `ScriptSession` and the shell's `Shell` handles clone it, so they can outlive the JS catalog object,
  and pass borrows of it into the core.
- Freeing a `Script`, `ScriptSession` or `Shell` only frees memory, the app drops their catalog entries
  explicitly.
- All catalogs of a module share one `EntryIdSource`, so an entry id identifies a script across
  catalogs of the same module. The app runs three core modules (main thread, batch worker, shell),
  each with its own id space.

**JS caches** (`packages/dashql/src/core/api.ts`)
- `DashQLCatalog.flatten()` returns a `DashQLFlatCatalog`, cached for the version of the catalog
  (`Catalog.version`). Publishes and drops made through sessions, scripts or the shell bump the
  version, so the next call flattens again. It isn't a `CatalogSnapshot`: it merges the entries into
  one read-only view for the catalog tree and the name index.
- `DashQLScriptSession` keeps the latest update that carries an analysis, sets `known_analysis` on
  every event it applies, and fills an update with `analysis_omitted` from the arrays of that update.
  An unchanged analysis therefore keeps its array identity: the decoration fields and the gutter of
  the editor compare the arrays they read, so a cursor move rebuilds only the focus decorations.

**App flow per keystroke** (`Workbook` of `packages/dashql-core-runtime/src/workbook.rs`, see
[dashql_runtime.md](dashql_runtime.md#per-keystroke))
1. The CodeMirror processor packs an `EditorEvent` and calls `Runtime.applyEditorEvent` with the key of the update it
   holds (`editorUpdateKey`: the session generation and a serial of the runtime); the workbook sets `known_analysis` if
   the editor holds the analysis of the script and applies the event to the session of the script, which analyzes.
2. If the text or the analysis changed, the workbook publishes the declarations into the session layer
   (`load_into_catalog`) and compiles the visualization of the script. Its own publish leaves the analysis of the script
   current although the catalog moved past its snapshot.
3. Only if that publish changed the catalog version, `mark_others_outdated` flags the other scripts on the same
   catalog, and the runtime flags those of the other workbooks on the connection, which share the catalog.
4. The editors tell the runtime which scripts they show (`showScript`, `hideScript`). `visible_scripts.rs` analyzes
   flagged scripts: the selected one at once, the other shown ones once the changes pause for
   `BACKGROUND_ANALYSIS_DELAY_MS` (analyze, compile, publish). If that publish changes the catalog version, e.g. a view
   over a table whose columns changed (`CREATE VIEW v AS SELECT * FROM a`), the other scripts are flagged again.

A failed analysis stays on the script as an update without available analysis, and the script is no longer flagged:
the same text against the same catalog fails again (`WorkbookScript::is_analysis_outdated`). A typed text whose analysis
failed is the text of the script, it is written. A failed action leaves the workbook as it was.

**Lazy analysis.** Restoring a workbook loads script text only; scripts stay outdated until first use. Connection
catalogs are restored and published before workbooks open. Runs analyze the outdated scripts first
(`Workbook::analyze_for_run`), shown scripts analyze as in step 4, and `analyzeOutdatedScript` analyzes one on request.
Passive rendering never analyzes. A catalog update of a connection (`CatalogDidUpdate`) marks the scripts on that
connection outdated; a reload from disk that adds, removes, moves or changes any script
(`Workbook::replace_from_storage`) marks every script of the workbook outdated.

**Planning and execution** (`packages/dashql-core-runtime/src/workbook_run/`, for a run of the workbook and of one script)
analyzes and publishes every script, re-analyzes them at the final catalog version, then calls
`plan_session`. The planner reads the published declarations and the inputs, and flags a relation whose
published kind (`TableDeclaration.is_view`) differs from the input. A connection of the plan names its default
database and schema, statements on `t` and `db.schema.t` are ordered as one relation.

## Invariants

1. Published entries are immutable; replacing one never changes analyses that hold the old version.
2. An analysis never resolves against its own published entry.
3. Dependencies and catalog entries hold declarations, never analyses.
4. The catalog locations of an analysis are resolved through the snapshot it was analyzed against.
5. The catalog version changes whenever what other entries resolve against may have changed, and only
   then (except descriptors, which compare bytes: a different encoding of the same schema bumps).
6. Database and schema ids are canonical per catalog and never reused.

## Known gaps

- **Full rebuild on change.** A publish that changes declarations clones the entry maps and rebuilds
  every global index, O(all entries).
- **Analysis side effect.** Id reservations go through `RefCell<IdReservations>` behind `&Catalog`.
  Snapshots are `Sync`, the catalog itself is not.
- **Script table versions.** Script tables carry `catalog_version = 0`, so `referenced_catalog_version`
  of references to script tables is 0.

## Code map

| Concern | File |
|---|---|
| Ids | `packages/dashql-core/src/catalog/ids.rs` |
| Entry data, names, declarations, `same_declarations` | `packages/dashql-core/src/catalog/entry.rs` |
| Catalog, snapshots, publishing, resolution, flatten | `packages/dashql-core/src/catalog/mod.rs` |
| Descriptors | `packages/dashql-core/src/catalog/descriptor.rs` |
| Name search index | `packages/dashql-core/src/catalog/names.rs` |
| The relations that statements touch | `packages/dashql-core/src/touched_relations.rs` |
| The relations of a connection | `packages/dashql-core-runtime/src/catalog_loader/`, `replace_tables` in `catalog/mod.rs` |
| Analyzer entry point, `AnalyzedScript` | `packages/dashql-core/src/analyzer/mod.rs` |
| Shared pass state | `packages/dashql-core/src/analyzer/state.rs` |
| Name resolution, schema inference | `packages/dashql-core/src/analyzer/name_resolution.rs` |
| Function checks: nested aggregates, unknown functions | `packages/dashql-core/src/analyzer/function_checks.rs` |
| Analysis types | `packages/dashql-core/src/analyzer/types.rs` |
| Script pipeline | `packages/dashql-core/src/script.rs` |
| Editor session | `packages/dashql-core/src/script_session.rs` |
| Completion | `packages/dashql-core/src/completion.rs` |
| Planner | `packages/dashql-core-runtime/src/planner/mod.rs` |
| Wasm boundary | `packages/dashql-core-bindings/src/lib.rs` |
| JS wrapper | `packages/dashql/src/core/api.ts` |
| App script state | `packages/dashql/src/platform/workbook/workbook_scripts.ts` |
| Tests | `packages/dashql-core/tests/catalog_test.rs`, `catalog_descriptor_test.rs`, `script_session_test.rs` |
