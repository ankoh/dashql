//! Tests of the catalog: loading, publishing, resolving and dropping entries.

use dashql_buffers::status::StatusCode;
use dashql_core::analyzer::ColumnResolution;
use dashql_core::capabilities::Capabilities;
use dashql_core::catalog::{Catalog, CatalogEntryId, CatalogLayer, CatalogTableId, EntryIdSource, INITIAL_ENTRY_ID};
use dashql_core::script::Script;

fn analyze(catalog: &Catalog, text: &str) -> Script {
    let mut script = Script::new(catalog);
    script.insert_text_at(0, text);
    script.analyze(catalog, true).unwrap();
    script
}

#[test]
fn flatten_empty() {
    let catalog = Catalog::new();
    let flat = catalog.flatten();
    assert_eq!(flat.catalog_version, catalog.version() as u64);
}

const TPCH_SCHEMA: &str = r#"
create table part (
   p_partkey integer not null,
   p_name varchar(55) not null,
   p_mfgr char(25) not null,
   p_brand char(10) not null,
   p_type varchar(25) not null,
   p_size integer not null,
   p_container char(10) not null,
   p_retailprice decimal(12,2) not null,
   p_comment varchar(23) not null,
   primary key (p_partkey)
);

create table supplier (
   s_suppkey integer not null,
   s_name char(25) not null,
   s_address varchar(40) not null,
   s_nationkey integer not null,
   s_phone char(15) not null,
   s_acctbal decimal(12,2) not null,
   s_comment varchar(101) not null,
   primary key (s_suppkey)
);

create table partsupp (
   ps_partkey integer not null,
   ps_suppkey integer not null,
   ps_availqty integer not null,
   ps_supplycost decimal(12,2) not null,
   ps_comment varchar(199) not null,
   primary key (ps_partkey,ps_suppkey)
);

create table customer (
   c_custkey integer not null,
   c_name varchar(25) not null,
   c_address varchar(40) not null,
   c_nationkey integer not null,
   c_phone char(15) not null,
   c_acctbal decimal(12,2) not null,
   c_mktsegment char(10) not null,
   c_comment varchar(117) not null,
   primary key (c_custkey)
);

create table orders (
   o_orderkey integer not null,
   o_custkey integer not null,
   o_orderstatus char(1) not null,
   o_totalprice decimal(12,2) not null,
   o_orderdate date not null,
   o_orderpriority char(15) not null,
   o_clerk char(15) not null,
   o_shippriority integer not null,
   o_comment varchar(79) not null,
   primary key (o_orderkey)
);

create table lineitem (
   l_orderkey integer not null,
   l_partkey integer not null,
   l_suppkey integer not null,
   l_linenumber integer not null,
   l_quantity decimal(12,2) not null,
   l_extendedprice decimal(12,2) not null,
   l_discount decimal(12,2) not null,
   l_tax decimal(12,2) not null,
   l_returnflag char(1) not null,
   l_linestatus char(1) not null,
   l_shipdate date not null,
   l_commitdate date not null,
   l_receiptdate date not null,
   l_shipinstruct char(25) not null,
   l_shipmode char(10) not null,
   l_comment varchar(44) not null,
   primary key (l_orderkey,l_linenumber)
);

create table nation (
   n_nationkey integer not null,
   n_name char(25) not null,
   n_regionkey integer not null,
   n_comment varchar(152) not null,
   primary key (n_nationkey)
);

create table region (
   r_regionkey integer not null,
   r_name char(25) not null,
   r_comment varchar(152) not null,
   primary key (r_regionkey)
);
"#;

#[test]
fn flatten_example_schema() {
    let mut catalog = Catalog::new();

    // Create script with TPCH schema
    let mut script = Script::new(&catalog);
    script.insert_text_at(0, TPCH_SCHEMA);
    script.scan();
    script.parse();
    script.analyze(&catalog, true).unwrap();
    let analyzed = script.analyzed.clone().unwrap();

    // Make sure the analyzed script matches expectations
    assert_eq!(analyzed.entry.databases_by_name.len(), 1);
    assert_eq!(analyzed.entry.schemas_by_qualified_name.len(), 1);
    assert_eq!(analyzed.entry.tables_by_qualified_name.len(), 8);

    // Add to catalog
    catalog.load_script(analyzed, CatalogLayer::SESSION).unwrap();

    // Flatten the catalog
    let flat = catalog.flatten();
    assert_eq!(flat.catalog_version, catalog.version() as u64);
    assert_eq!(flat.databases.unwrap().len(), 1);
    assert_eq!(flat.schemas.unwrap().len(), 1);
}

/// The tables of a flattened catalog as `database.schema.table(columns)`, read from the databases down
fn flat_tables(flat: &dashql_buffers::catalog::FlatCatalogT) -> Vec<String> {
    let names = flat.name_dictionary.as_ref().unwrap();
    let (schemas, tables, columns) =
        (flat.schemas.as_ref().unwrap(), flat.tables.as_ref().unwrap(), flat.columns.as_ref().unwrap());
    let mut out = Vec::new();
    for database in flat.databases.as_ref().unwrap() {
        for schema in &schemas[database.child_begin as usize..][..database.child_count as usize] {
            assert_eq!(schema.flat_parent_idx, database.flat_entry_idx);
            for table in &tables[schema.child_begin as usize..][..schema.child_count as usize] {
                assert_eq!(table.flat_parent_idx, schema.flat_entry_idx);
                let columns: Vec<&str> = columns[table.child_begin as usize..][..table.child_count as usize]
                    .iter()
                    .map(|column| {
                        assert_eq!(column.flat_parent_idx, table.flat_entry_idx);
                        names[column.name_id as usize].as_str()
                    })
                    .collect();
                let name = |entry: &dashql_buffers::catalog::FlatCatalogEntryT| names[entry.name_id as usize].clone();
                out.push(format!("{}.{}.{}({})", name(database), name(schema), name(table), columns.join(",")));
            }
        }
    }
    out
}

#[test]
fn flatten_matching_keeps_the_tables_whose_qualified_name_contains_the_text() {
    let mut catalog = Catalog::new();
    let script = analyze(
        &catalog,
        r#"create table hive.sales.orders(id int, total int); create table hive.sales.customers(name text);
           create table hive.web.clicks(url text); create table tpch.tiny."Orders"(o int); create table loose(l int);"#,
    );
    catalog.load_script(script.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();

    let matching = |text: &str| flat_tables(&catalog.flatten_matching(text));
    assert_eq!(matching("  "), flat_tables(&catalog.flatten()));
    assert_eq!(matching("ORDERS"), ["hive.sales.orders(id,total)", "tpch.tiny.Orders(o)"]);
    // The name of a schema keeps its tables, and a text can span the parts of the name
    assert_eq!(matching("sales"), ["hive.sales.customers(name)", "hive.sales.orders(id,total)"]);
    assert_eq!(matching("web.cl"), ["hive.web.clicks(url)"]);
    assert_eq!(matching("loose"), ["..loose(l)"]);
    // Columns don't count, and nothing keeps no database
    assert!(matching("total").is_empty());
    assert!(catalog.flatten_matching("nothing").databases.unwrap().is_empty());
}

#[test]
fn table_by_name_takes_the_table_that_the_flattened_catalog_shows() {
    let mut catalog = Catalog::new();
    let first = analyze(&catalog, "create table db.main.t(a int); create table loose(l int);");
    let second = analyze(&catalog, "create table db.main.t(b varchar(3), c int);");
    catalog.load_script(first.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    catalog.load_script(second.analyzed.clone().unwrap(), CatalogLayer::CONNECTION).unwrap();

    let columns = |database: &str, schema: &str, table: &str| {
        let table = catalog.table_by_name(&(database.into(), schema.into(), table.into()))?;
        Some(table.table_columns.iter().map(|c| c.column_name.text.to_string()).collect::<Vec<_>>().join(","))
    };
    // The connection comes before the sessions
    assert_eq!(columns("db", "main", "t").as_deref(), Some("b,c"));
    assert_eq!(flat_tables(&catalog.flatten()), ["..loose(l)", "db.main.t(b,c)"]);
    assert_eq!(columns("", "", "loose").as_deref(), Some("l"));
    assert_eq!(columns("db", "main", "gone"), None);
}

#[test]
fn load_scripts_publishes_one_generation() {
    let mut catalog = Catalog::new();
    let relations = analyze(&catalog, "create table db.schema.items(id int);");
    let functions = analyze(&catalog, "create function db.schema.item_count() returns int;");
    let previous_version = catalog.version();

    catalog
        .load_scripts(&[
            (relations.analyzed.clone().unwrap(), CatalogLayer::CONNECTION),
            (functions.analyzed.clone().unwrap(), CatalogLayer::SESSION),
        ])
        .unwrap();

    assert_eq!(catalog.version(), previous_version + 1);
    assert!(catalog.contains(relations.catalog_entry_id()));
    assert!(catalog.contains(functions.catalog_entry_id()));
    let entries: Vec<(CatalogEntryId, CatalogLayer, usize, usize)> = catalog
        .entries_ranked()
        .map(|(layer, entry)| {
            let data = entry.data();
            (data.catalog_entry_id, layer, data.table_declarations.len(), data.function_declarations.len())
        })
        .collect();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0], (relations.catalog_entry_id(), CatalogLayer::CONNECTION, 1, 0));
    assert_eq!(entries[1], (functions.catalog_entry_id(), CatalogLayer::SESSION, 0, 1));
}

#[test]
fn load_scripts_updates_loaded_scripts_and_layers_once() {
    let mut catalog = Catalog::new();
    let mut first = analyze(&catalog, "create table db.schema.old_table(id int);");
    let second = analyze(&catalog, "create table db.schema.second_table(id int);");
    catalog.load_script(first.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    catalog.load_script(second.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();

    first.replace_text("create table db.schema.new_table(id int);");
    first.analyze(&catalog, true).unwrap();
    let previous_version = catalog.version();
    catalog
        .load_scripts(&[
            (first.analyzed.clone().unwrap(), CatalogLayer::CONNECTION),
            (second.analyzed.clone().unwrap(), CatalogLayer::SESSION),
        ])
        .unwrap();

    assert_eq!(catalog.version(), previous_version + 1);
    let ranked: Vec<(CatalogEntryId, CatalogLayer)> =
        catalog.entries_ranked().map(|(layer, entry)| (entry.data().catalog_entry_id, layer)).collect();
    assert_eq!(
        ranked,
        vec![(first.catalog_entry_id(), CatalogLayer::CONNECTION), (second.catalog_entry_id(), CatalogLayer::SESSION)]
    );
    let entry = catalog.entry(first.catalog_entry_id()).expect("first").data();
    assert_eq!(entry.table_declarations.len(), 1);
    assert_eq!(entry.table_declarations[0].table_name.table_name.text(), "new_table");
}

#[test]
fn load_scripts_validation_failure_preserves_catalog() {
    let mut catalog = Catalog::new();
    let loaded = analyze(&catalog, "create table db.schema.loaded(id int);");
    let valid = analyze(&catalog, "create table db.schema.valid(id int);");
    catalog.load_script(loaded.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    let previous_version = catalog.version();

    // A batch that loads the same script twice collides
    let valid_analyzed = valid.analyzed.clone().unwrap();
    let error = catalog
        .load_scripts(&[
            (valid_analyzed.clone(), CatalogLayer::SESSION),
            (valid_analyzed.clone(), CatalogLayer::SESSION),
        ])
        .unwrap_err();
    assert_eq!(error.status, Some(StatusCode::EXTERNAL_ID_COLLISION));
    assert_eq!(catalog.version(), previous_version);
    assert!(catalog.contains(loaded.catalog_entry_id()));
    assert!(!catalog.contains(valid.catalog_entry_id()));

    let other_catalog = Catalog::new();
    let mismatched = analyze(&other_catalog, "create table db.schema.other(id int);");
    let error = catalog
        .load_scripts(&[
            (valid_analyzed, CatalogLayer::SESSION),
            (mismatched.analyzed.clone().unwrap(), CatalogLayer::SESSION),
        ])
        .unwrap_err();
    assert_eq!(error.status, Some(StatusCode::CATALOG_MISMATCH));
    assert_eq!(catalog.version(), previous_version);
    assert!(!catalog.contains(valid.catalog_entry_id()));
}

#[test]
fn drop_script_removes_unreferenced_databases_and_schemas() {
    let mut catalog = Catalog::new();
    let first = analyze(&catalog, "create table db.main.t(a int);");
    let second = analyze(&catalog, "create table db.main.u(a int); create table other.x.v(a int);");
    catalog.load_script(first.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    catalog.load_script(second.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    assert_eq!(catalog.databases().len(), 2);
    assert_eq!(catalog.schemas().len(), 2);

    let version = catalog.version();
    catalog.drop_script(second.catalog_entry_id());
    assert!(catalog.version() > version);
    assert!(!catalog.contains(second.catalog_entry_id()));
    // db.main stays referenced by the first script
    assert_eq!(catalog.databases().keys().map(|k| &**k).collect::<Vec<_>>(), vec!["db"]);
    assert_eq!(catalog.schemas().len(), 1);
    assert_eq!(catalog.entries_by_qualified_schema().len(), 1);
    assert_eq!(catalog.entries_by_schema().len(), 1);

    // Unknown scripts are ignored
    let version = catalog.version();
    catalog.drop_script(second.catalog_entry_id());
    assert_eq!(catalog.version(), version);

    catalog.drop_script(first.catalog_entry_id());
    assert!(catalog.databases().is_empty());
    assert!(catalog.schemas().is_empty());
    assert_eq!(catalog.entries_ranked().count(), 0);
}

#[test]
fn clear_removes_all_entries() {
    let mut catalog = Catalog::new();
    let script = analyze(&catalog, "create table db.main.t(a int);");
    catalog.load_script(script.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    let version = catalog.version();
    catalog.clear();
    assert!(catalog.version() > version);
    assert!(!catalog.contains(script.catalog_entry_id()));
    assert!(catalog.entry(script.catalog_entry_id()).is_none());
    assert!(catalog.databases().is_empty());
    assert!(catalog.schemas().is_empty());
    assert_eq!(catalog.entries_ranked().count(), 0);
    assert!(catalog.flatten().databases.unwrap().is_empty());
}

#[test]
fn entries_resolve_tables_by_name() {
    let mut catalog = Catalog::new();
    let first = analyze(&catalog, "create table db.main.t(a int); create table db.main.u(b int);");
    let second = analyze(&catalog, "create table db.main.t(c int);");
    catalog.load_script(first.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    catalog.load_script(second.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();

    let entry = catalog.entry(first.catalog_entry_id()).unwrap().data();
    let mut found = Vec::new();
    entry.resolve_table_in_schema("main", "t", &mut found, 10);
    assert_eq!(found.len(), 1);
    // A limit stops the search
    let mut found = Vec::new();
    entry.resolve_table_everywhere("u", &mut found, 1);
    assert_eq!(found.len(), 1);
    let mut found = Vec::new();
    entry.resolve_table_everywhere("missing", &mut found, 10);
    assert!(found.is_empty());
}

#[test]
fn table_ids_pack_and_unpack() {
    let id = CatalogTableId::new(7, 9);
    assert_eq!(id.pack(), (7 << 32) | 9);
    assert_eq!(CatalogTableId::unpack(id.pack()), id);
}

#[test]
fn database_and_schema_ids_are_reserved_once() {
    let catalog = Catalog::new();
    let first = catalog.reserve_database_id("db");
    assert_eq!(catalog.reserve_database_id("db"), first);
    assert_ne!(catalog.reserve_database_id("other"), first);
    let schema = catalog.reserve_schema_id("db", "main", first);
    assert_eq!(catalog.reserve_schema_id("db", "main", first), schema);
    assert_ne!(catalog.reserve_schema_id("db", "second", first), schema);
    assert_eq!(schema.database, first);
    let entry_a = catalog.allocate_entry_id();
    assert_eq!(catalog.allocate_entry_id(), entry_a + 1);
}

#[test]
fn shared_entry_id_source() {
    let source = EntryIdSource::new();
    let first = Catalog::with_entry_ids(source.clone());
    let second = Catalog::with_entry_ids(source);
    assert_eq!(first.allocate_entry_id(), INITIAL_ENTRY_ID);
    assert_eq!(second.allocate_entry_id(), INITIAL_ENTRY_ID + 1);
    assert_eq!(Catalog::new().allocate_entry_id(), INITIAL_ENTRY_ID);
}

#[test]
fn republished_scripts_do_not_retain_earlier_versions() {
    let mut catalog = Catalog::new();
    let mut a = analyze(&catalog, "create table a (x integer); select y from b");
    let mut b = analyze(&catalog, "create table b (y integer); select x from a");
    catalog.load_script(a.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    catalog.load_script(b.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    let first_a = std::sync::Arc::downgrade(a.analyzed.as_ref().unwrap());
    let first_b = std::sync::Arc::downgrade(b.analyzed.as_ref().unwrap());

    // Each analysis depends on the published version of the other script
    for _ in 0..100 {
        a.analyze(&catalog, true).unwrap();
        catalog.load_script(a.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
        b.analyze(&catalog, true).unwrap();
        catalog.load_script(b.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    }
    assert!(first_a.upgrade().is_none());
    assert!(first_b.upgrade().is_none());

    // The dependencies still resolve the columns of the other script
    let analyzed = a.analyzed.as_ref().unwrap();
    let loc = analyzed
        .expressions
        .iter()
        .find_map(|e| match e.column_ref()?.resolved {
            ColumnResolution::TableColumn(loc) => Some(loc),
            _ => None,
        })
        .expect("column y resolves");
    assert_eq!(&*analyzed.table(loc.table).unwrap().table_name.table_name.text, "b");
}

#[test]
fn republishing_equal_declarations_keeps_the_version() {
    let mut catalog = Catalog::new();
    let mut script = analyze(&catalog, "create table a (x integer); select x from a");
    catalog.load_script(script.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    let version = catalog.version();

    // Another query over the same declarations
    script.replace_text("create table a (x integer); select x + 1 as y from a where x > 0");
    script.analyze(&catalog, true).unwrap();
    catalog.load_script(script.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    assert_eq!(catalog.version(), version);
    assert!(std::sync::Arc::ptr_eq(
        catalog.entry(script.catalog_entry_id()).unwrap().shared_data(),
        &script.analyzed.as_ref().unwrap().entry
    ));

    // A new column, a renamed table and a new layer are new declarations
    for (text, layer) in [
        ("create table a (x integer, z integer)", CatalogLayer::SESSION),
        ("create table b (x integer, z integer)", CatalogLayer::SESSION),
        ("create table b (x integer, z integer)", CatalogLayer::CONNECTION),
    ] {
        script.replace_text(text);
        script.analyze(&catalog, true).unwrap();
        let before = catalog.version();
        catalog.load_script(script.analyzed.clone().unwrap(), layer).unwrap();
        assert_eq!(catalog.version(), before + 1, "{text} in layer {layer:?}");
    }
}

#[test]
fn republishing_equal_functions_keeps_the_version() {
    let mut catalog = Catalog::new();
    let mut script = analyze(
        &catalog,
        "create function f(x integer) returns integer; create aggregate g(x integer) returns integer",
    );
    catalog.load_script(script.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    let version = catalog.version();

    // The same functions with other whitespace and casing
    script.replace_text(
        "create function F(x integer)\n    returns integer;\ncreate aggregate g(x integer) returns integer",
    );
    script.analyze(&catalog, true).unwrap();
    catalog.load_script(script.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    assert_eq!(catalog.version(), version);

    // Another parameter name or type, return type, parameter count or aggregate flag is a new declaration
    for text in [
        "create function f(y integer) returns integer; create aggregate g(x integer) returns integer",
        "create function f(x text) returns integer; create aggregate g(x integer) returns integer",
        "create function f(x text) returns text; create aggregate g(x integer) returns integer",
        "create function f(x text, y text) returns text; create aggregate g(x integer) returns integer",
        "create function f(x text, y text) returns text; create function g(x integer) returns integer",
    ] {
        script.replace_text(text);
        script.analyze(&catalog, true).unwrap();
        let before = catalog.version();
        catalog.load_script(script.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
        assert_eq!(catalog.version(), before + 1, "{text}");
    }
}

#[test]
fn published_scripts_do_not_retain_their_analysis() {
    let mut catalog = Catalog::new();
    let mut script = analyze(&catalog, "create table a (x integer); select x from a");
    catalog.load_script(script.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    let published = std::sync::Arc::downgrade(script.analyzed.as_ref().unwrap());

    // The catalog keeps the declarations and names of the published analysis, not the analysis
    script.replace_text("create table a (x integer); select 1");
    script.analyze(&catalog, true).unwrap();
    assert!(published.upgrade().is_none());
    let entry = catalog.entry(script.catalog_entry_id()).unwrap();
    assert_eq!(&*entry.data().table_declarations[0].table_name.table_name.text, "a");
    assert!(entry.name_search_index().search(b"a").next().is_some());
}

#[test]
fn analyses_keep_the_snapshot_they_resolved_against() {
    let mut catalog = Catalog::new();
    let mut schema = analyze(&catalog, "create table a (x integer, y integer, z integer)");
    catalog.load_script(schema.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    let mut query = analyze(&catalog, "select z from a where z = 1");
    let analyzed = query.analyzed.clone().unwrap();
    assert!(catalog.is_current(&analyzed.snapshot));

    // The published table loses the columns the query resolved to
    schema.replace_text("create table a (x integer)");
    schema.analyze(&catalog, true).unwrap();
    catalog.load_script(schema.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    assert!(!catalog.is_current(&analyzed.snapshot));

    // The analysis still resolves its locations through its snapshot
    let loc = analyzed
        .expressions
        .iter()
        .find_map(|e| match e.column_ref()?.resolved {
            ColumnResolution::TableColumn(loc) => Some(loc),
            _ => None,
        })
        .expect("column z resolves");
    let table = analyzed.table(loc.table).unwrap();
    assert_eq!(&*table.table_columns[loc.column as usize].column_name.text, "z");
    assert_eq!(catalog.table(loc.table).unwrap().table_columns.len(), 1);

    // So does completion on the outdated analysis
    let cursor = query.move_cursor(&catalog, "select z from a where z".len());
    let completion = Script::complete_at_cursor(&cursor, 10).unwrap();
    assert!(completion.candidates.iter().any(|c| &*c.completion_text == "z"));
}

#[test]
fn snapshots_and_analyses_can_be_shared_across_threads() {
    fn shareable<T: Send + Sync>() {}
    shareable::<dashql_core::catalog::CatalogSnapshot>();
    shareable::<dashql_core::analyzer::AnalyzedScript>();
}

/// The table ids and column ids of a script by table name
fn declared_ids(script: &Script) -> Vec<(String, u32, Vec<(String, u32)>)> {
    let entry = &script.analyzed.as_ref().unwrap().entry;
    let mut tables: Vec<_> = entry
        .table_declarations
        .iter()
        .map(|t| {
            let mut columns: Vec<_> =
                t.table_columns.iter().map(|c| (c.column_name.text().to_string(), c.column_id)).collect();
            columns.sort();
            (t.table_name.table_name.text().to_string(), t.table_id.object, columns)
        })
        .collect();
    tables.sort();
    tables
}

#[test]
fn declarations_keep_their_ids_when_the_script_moves_them() {
    let mut catalog = Catalog::new();
    let mut script = analyze(&catalog, "create table b (y integer); create function f(x integer) returns integer;");
    catalog.load_script(script.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    assert_eq!(declared_ids(&script), vec![("b".into(), 0, vec![("y".into(), 0)])]);
    let b = script.analyzed.as_ref().unwrap().entry.table_declarations[0].table_id;

    // A table and a column declared in front of the earlier ones get new ids, the earlier ones keep theirs
    script.replace_text(
        "create table a (x integer); create table b (x integer, y integer); create function g() returns integer; create function f(x integer) returns integer;",
    );
    script.analyze(&catalog, true).unwrap();
    assert_eq!(
        declared_ids(&script),
        vec![("a".into(), 1, vec![("x".into(), 0)]), ("b".into(), 0, vec![("x".into(), 1), ("y".into(), 0)])]
    );
    let entry = &script.analyzed.as_ref().unwrap().entry;
    assert_eq!(entry.table_declarations[1].table_id, b);
    let functions: Vec<_> = entry.function_declarations.iter().map(|f| f.function_id.object).collect();
    assert_eq!(functions, vec![1, 0]);

    // References resolve to the same ids
    catalog.load_script(script.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    let query = analyze(&catalog, "select y from b");
    let analyzed = query.analyzed.as_ref().unwrap();
    let resolved = analyzed.table_references[0].inner.as_ref().unwrap().resolved_table.as_ref().unwrap();
    assert_eq!(resolved.catalog_table_id, b);

    // Dropping the script releases its ids
    catalog.drop_script(script.catalog_entry_id());
    script.replace_text("create table a (x integer)");
    script.analyze(&catalog, true).unwrap();
    assert_eq!(declared_ids(&script), vec![("a".into(), 0, vec![("x".into(), 0)])]);
}

#[test]
fn repeated_names_get_ids_by_occurrence() {
    let catalog = Catalog::new();
    let script = analyze(&catalog, "create table t (a integer); drop table t; create table t (a integer, a text);");
    let entry = &script.analyzed.as_ref().unwrap().entry;
    let tables: Vec<_> = entry.table_declarations.iter().map(|t| t.table_id.object).collect();
    assert_eq!(tables, vec![0, 1]);
    let columns: Vec<_> = entry.table_declarations[1].table_columns.iter().map(|c| c.column_id).collect();
    assert_eq!(columns, vec![0, 1]);
}

#[test]
fn capabilities_make_earlier_analyses_outdated() {
    let mut catalog = Catalog::new();
    let analyzed = analyze(&catalog, "select :min").analyzed.clone().unwrap();
    assert!(catalog.is_current(&analyzed.snapshot));

    // Setting the same capabilities keeps the analysis current, other ones don't
    catalog.set_capabilities(Capabilities::ALL);
    assert!(catalog.is_current(&analyzed.snapshot));
    catalog.set_capabilities(Capabilities::NONE);
    assert!(!catalog.is_current(&analyzed.snapshot));
}
