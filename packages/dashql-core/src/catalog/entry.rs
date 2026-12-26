//! The declarations of a catalog entry.
//!
//! Analyzed scripts and descriptor pools both expose their declarations through [`CatalogEntryData`].
//! Names are shared strings, so qualified names stay valid across entries without borrowing the name
//! registries of other entries.

use super::ids::*;
use crate::hash::HashMap;
use dashql_parser::span::TextSpan;
use std::collections::BTreeMap;
use std::sync::Arc;

/// The id of a name within the names of its catalog entry
pub type NameId = u32;

/// A name of a catalog entry
#[derive(Clone, Debug)]
pub struct Name {
    /// The catalog entry that registered the name
    pub entry: CatalogEntryId,
    /// The name id within that entry
    pub id: NameId,
    /// The text
    pub text: Arc<str>,
}

impl Name {
    pub fn text(&self) -> &str {
        &self.text
    }
}

/// A qualified table name
#[derive(Clone, Debug)]
pub struct QualifiedTableName {
    /// The AST node id in the declaring script
    pub ast_node_id: Option<u32>,
    /// The database name, empty when not qualified
    pub database_name: Name,
    /// The schema name, empty when not qualified
    pub schema_name: Name,
    /// The table name
    pub table_name: Name,
}

/// The lookup key of a qualified name: (database, schema, table)
pub type QualifiedKey = (Arc<str>, Arc<str>, Arc<str>);

impl QualifiedTableName {
    pub fn key(&self) -> QualifiedKey {
        (self.database_name.text.clone(), self.schema_name.text.clone(), self.table_name.text.clone())
    }

    /// The qualified name for debug output
    pub fn debug_string(&self) -> String {
        debug_string(&self.database_name.text, &self.schema_name.text, &self.table_name.text)
    }
}

fn debug_string(database: &str, schema: &str, name: &str) -> String {
    let mut out = String::new();
    if !database.is_empty() {
        out.push_str(database);
        out.push('.');
        out.push_str(schema);
        out.push('.');
    } else if !schema.is_empty() {
        out.push_str(schema);
        out.push('.');
    }
    out.push_str(name);
    out
}

/// A qualified column name
#[derive(Clone, Debug)]
pub struct QualifiedColumnName {
    /// The AST node id in the declaring script
    pub ast_node_id: Option<u32>,
    /// The table alias qualifying the column, if any
    pub table_alias: Option<Name>,
    /// The column name
    pub column_name: Name,
}

/// A qualified function name
#[derive(Clone, Debug)]
pub struct QualifiedFunctionName {
    /// The AST node id in the declaring script
    pub ast_node_id: Option<u32>,
    /// The database name, empty when not qualified
    pub database_name: Name,
    /// The schema name, empty when not qualified
    pub schema_name: Name,
    /// The function name
    pub function_name: Name,
}

impl QualifiedFunctionName {
    pub fn key(&self) -> QualifiedKey {
        (self.database_name.text.clone(), self.schema_name.text.clone(), self.function_name.text.clone())
    }

    /// The qualified name for debug output
    pub fn debug_string(&self) -> String {
        debug_string(&self.database_name.text, &self.schema_name.text, &self.function_name.text)
    }
}

/// A table column
#[derive(Clone, Debug)]
pub struct TableColumn {
    /// The qualified object id, packs the table id and the column index
    pub object_id: QualifiedCatalogObjectId,
    /// The table of the column
    pub table: Option<CatalogTableId>,
    /// The AST node id in the declaring script
    pub ast_node_id: Option<u32>,
    /// The column name
    pub column_name: Name,
    /// The text of the declared type, None if a column has no declaration or nothing tells the type.
    /// It's text because nothing reads more than that, and a packed catalog would have to parse every column again.
    pub column_type: Option<Arc<str>>,
    /// The text of the column definition in the declaring script, None for derived columns
    pub location: Option<TextSpan>,
}

impl TableColumn {
    /// The id of the column within its table, stable across versions of the declaring entry
    pub fn column_id(&self) -> u32 {
        self.object_id.unpack_table_column_id().1
    }
}

/// A table declaration
#[derive(Clone, Debug)]
pub struct TableDeclaration {
    /// The qualified object id of the table
    pub object_id: QualifiedCatalogObjectId,
    /// The catalog version
    pub catalog_version: CatalogVersion,
    /// The schema of the table
    pub catalog_schema_id: QualifiedCatalogObjectId,
    /// The AST node id of the declaration in the declaring script
    pub ast_node_id: Option<u32>,
    /// The id of the declaring statement
    pub ast_statement_id: Option<u32>,
    /// The root node of the name scope of the defining SELECT, for derived tables
    pub ast_scope_root: Option<u32>,
    /// Declared by CREATE VIEW?
    pub is_view: bool,
    /// The qualified table name
    pub table_name: QualifiedTableName,
    /// The columns, in declaration order
    pub table_columns: Vec<TableColumn>,
    /// The column indexes by name
    pub table_columns_by_name: HashMap<Arc<str>, usize>,
    /// The text of the table name in the declaring script: the script of a session, or the script
    /// that a descriptor was built from
    pub location: Option<TextSpan>,
}

impl TableDeclaration {
    pub fn new(schema: QualifiedCatalogObjectId, table_id: CatalogTableId, table_name: QualifiedTableName) -> Self {
        Self {
            object_id: QualifiedCatalogObjectId::table(table_id),
            catalog_version: 0,
            catalog_schema_id: schema,
            ast_node_id: None,
            ast_statement_id: None,
            ast_scope_root: None,
            is_view: false,
            table_name,
            table_columns: Vec::new(),
            table_columns_by_name: HashMap::default(),
            location: None,
        }
    }

    pub fn table_id(&self) -> CatalogTableId {
        self.object_id.unpack_table_id()
    }

    /// Find a column by name
    pub fn column_by_name(&self, name: &str) -> Option<&TableColumn> {
        self.table_columns_by_name.get(name).and_then(|&i| self.table_columns.get(i))
    }

    /// Find a column by its id
    pub fn column_by_id(&self, column_id: u32) -> Option<&TableColumn> {
        self.table_columns.iter().find(|c| c.column_id() == column_id)
    }
}

/// A function parameter
#[derive(Clone, Debug)]
pub struct FunctionParam {
    /// The AST node id in the declaring script
    pub ast_node_id: Option<u32>,
    /// The parameter name
    pub param_name: Name,
    /// The parameter type as written, empty when not specified
    pub param_type: Arc<str>,
    /// What the parameter means, only from descriptors, empty without a description
    pub description: Arc<str>,
    /// May a call leave the parameter out? Only from descriptors.
    pub is_optional: bool,
}

/// A function declaration
#[derive(Clone, Debug)]
pub struct FunctionDeclaration {
    /// The qualified object id of the function
    pub object_id: QualifiedCatalogObjectId,
    /// The schema of the function
    pub catalog_schema_id: QualifiedCatalogObjectId,
    /// Whether the function is an aggregate function
    pub is_aggregate: bool,
    /// The AST node id in the declaring script, None for descriptor functions
    pub ast_node_id: Option<u32>,
    /// The id of the declaring statement
    pub ast_statement_id: Option<u32>,
    /// The qualified function name
    pub function_name: QualifiedFunctionName,
    /// The parameters, in declaration order
    pub params: Vec<FunctionParam>,
    /// The return type as written, empty when not specified
    pub return_type: Arc<str>,
    /// What the function does, only from descriptors, empty without a description
    pub description: Arc<str>,
    /// The text of the function name in the declaring script
    pub location: Option<TextSpan>,
}

impl FunctionDeclaration {
    pub fn function_id(&self) -> CatalogFunctionId {
        self.object_id.unpack_function_id()
    }
}

/// A referenced database
#[derive(Clone, Debug)]
pub struct DatabaseReference {
    /// The qualified object id of the database
    pub object_id: QualifiedCatalogObjectId,
    /// The database name
    pub database_name: Arc<str>,
    /// The database alias, empty when not aliased
    pub database_alias: Arc<str>,
}

impl DatabaseReference {
    pub fn database_id(&self) -> CatalogDatabaseId {
        self.object_id.unpack_database_id()
    }
}

/// A referenced schema
#[derive(Clone, Debug)]
pub struct SchemaReference {
    /// The qualified object id, packs the database and schema ids
    pub object_id: QualifiedCatalogObjectId,
    /// The database name
    pub database_name: Arc<str>,
    /// The schema name
    pub schema_name: Arc<str>,
}

impl SchemaReference {
    pub fn database_id(&self) -> CatalogDatabaseId {
        self.object_id.unpack_schema_id().0
    }
    pub fn schema_id(&self) -> CatalogSchemaId {
        self.object_id.unpack_schema_id().1
    }
}

/// The location of a table: catalog entry and index of the declaration
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TableLoc {
    /// The catalog entry that declares the table
    pub entry: CatalogEntryId,
    /// The index in the table declarations of the entry
    pub index: u32,
}

/// The location of a table column
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ColumnLoc {
    /// The table of the column
    pub table: TableLoc,
    /// The index in the columns of the table
    pub column: u32,
}

/// The location of an object in the vectors of a catalog entry
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ObjectLoc {
    /// The catalog entry that declares the object
    pub entry: CatalogEntryId,
    /// The index in the declaration vector of the object kind
    pub index: u32,
}

/// A catalog object: a declaration of a catalog entry
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CatalogObjectRef {
    Database(ObjectLoc),
    Schema(ObjectLoc),
    Table(TableLoc),
    Column(ColumnLoc),
    Function(ObjectLoc),
}

impl CatalogObjectRef {
    /// The entry that declares the object
    pub fn entry(&self) -> CatalogEntryId {
        match self {
            CatalogObjectRef::Database(l) | CatalogObjectRef::Schema(l) | CatalogObjectRef::Function(l) => l.entry,
            CatalogObjectRef::Table(t) => t.entry,
            CatalogObjectRef::Column(c) => c.table.entry,
        }
    }
}

/// The declarations of a catalog entry and their indexes
#[derive(Clone, Debug, Default)]
pub struct CatalogEntryData {
    /// The id of the catalog entry
    pub catalog_entry_id: CatalogEntryId,
    /// The catalog version when the entry was created
    pub catalog_version: CatalogVersion,
    /// The databases the entry references, in registration order
    pub database_references: Vec<DatabaseReference>,
    /// The schemas the entry references, in registration order
    pub schema_references: Vec<SchemaReference>,
    /// The tables the entry declares, in declaration order
    pub table_declarations: Vec<TableDeclaration>,
    /// The functions the entry declares, in declaration order
    pub function_declarations: Vec<FunctionDeclaration>,
    /// Database references by name
    pub databases_by_name: HashMap<Arc<str>, usize>,
    /// Schema references by (database, schema)
    pub schemas_by_qualified_name: BTreeMap<(Arc<str>, Arc<str>), usize>,
    /// Tables by (database, schema, table)
    pub tables_by_qualified_name: HashMap<QualifiedKey, usize>,
    /// Tables by name, in declaration order
    pub tables_by_unqualified_name: BTreeMap<Arc<str>, Vec<usize>>,
    /// Tables by (schema, database), in declaration order
    pub tables_by_unqualified_schema: BTreeMap<(Arc<str>, Arc<str>), Vec<usize>>,
    /// Table columns by name, in declaration order
    pub table_columns_by_name: BTreeMap<Arc<str>, Vec<ColumnLoc>>,
    /// Functions by (database, schema, function)
    pub functions_by_qualified_name: HashMap<QualifiedKey, usize>,
    /// Functions by name, in declaration order
    pub functions_by_unqualified_name: BTreeMap<Arc<str>, Vec<usize>>,
    /// Are the functions all functions of the engine? Only a descriptor of a connection says so, see
    /// `CatalogDescriptor.functions_complete`.
    pub functions_complete: bool,
    /// Table indexes by table id
    pub tables_by_id: HashMap<u32, usize>,
}

impl CatalogEntryData {
    pub fn new(catalog_entry_id: CatalogEntryId, catalog_version: CatalogVersion) -> Self {
        Self { catalog_entry_id, catalog_version, ..Default::default() }
    }

    /// Does another version of the entry declare the same objects?
    ///
    /// Compares what other entries resolve against: the ids and names of the databases, schemas,
    /// tables, columns and functions. AST positions and name ids are ignored, only the declaring
    /// script reads them.
    pub fn same_declarations(&self, other: &CatalogEntryData) -> bool {
        fn same_table_name(a: &QualifiedTableName, b: &QualifiedTableName) -> bool {
            a.key() == b.key()
        }
        fn same_column(a: &TableColumn, b: &TableColumn) -> bool {
            a.object_id == b.object_id && a.table == b.table && a.column_name.text == b.column_name.text
        }
        fn same_table(a: &TableDeclaration, b: &TableDeclaration) -> bool {
            a.object_id == b.object_id
                && a.catalog_version == b.catalog_version
                && a.catalog_schema_id == b.catalog_schema_id
                && a.is_view == b.is_view
                && same_table_name(&a.table_name, &b.table_name)
                && a.table_columns.len() == b.table_columns.len()
                && a.table_columns.iter().zip(&b.table_columns).all(|(a, b)| same_column(a, b))
        }
        fn same_param(a: &FunctionParam, b: &FunctionParam) -> bool {
            a.param_name.text == b.param_name.text
                && a.param_type == b.param_type
                && a.description == b.description
                && a.is_optional == b.is_optional
        }
        fn same_function(a: &FunctionDeclaration, b: &FunctionDeclaration) -> bool {
            a.object_id == b.object_id
                && a.catalog_schema_id == b.catalog_schema_id
                && a.is_aggregate == b.is_aggregate
                && a.function_name.key() == b.function_name.key()
                && a.return_type == b.return_type
                && a.description == b.description
                && a.params.len() == b.params.len()
                && a.params.iter().zip(&b.params).all(|(a, b)| same_param(a, b))
        }
        fn same<T>(a: &[T], b: &[T], eq: impl Fn(&T, &T) -> bool) -> bool {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| eq(a, b))
        }
        self.catalog_entry_id == other.catalog_entry_id
            && same(&self.database_references, &other.database_references, |a, b| {
                a.object_id == b.object_id && a.database_name == b.database_name && a.database_alias == b.database_alias
            })
            && same(&self.schema_references, &other.schema_references, |a, b| {
                a.object_id == b.object_id && a.database_name == b.database_name && a.schema_name == b.schema_name
            })
            && same(&self.table_declarations, &other.table_declarations, same_table)
            && same(&self.function_declarations, &other.function_declarations, same_function)
            && self.functions_complete == other.functions_complete
    }

    /// The location of a table of this entry
    pub fn table_loc(&self, index: usize) -> TableLoc {
        TableLoc { entry: self.catalog_entry_id, index: index as u32 }
    }

    /// The id of an object of this entry, the default id for an object outside of it
    pub fn object_id(&self, object: CatalogObjectRef) -> QualifiedCatalogObjectId {
        let id = match object {
            CatalogObjectRef::Database(l) => self.database_references.get(l.index as usize).map(|d| d.object_id),
            CatalogObjectRef::Schema(l) => self.schema_references.get(l.index as usize).map(|s| s.object_id),
            CatalogObjectRef::Table(t) => self.table_declarations.get(t.index as usize).map(|t| t.object_id),
            CatalogObjectRef::Column(c) => self
                .table_declarations
                .get(c.table.index as usize)
                .and_then(|t| t.table_columns.get(c.column as usize))
                .map(|c| c.object_id),
            CatalogObjectRef::Function(l) => self.function_declarations.get(l.index as usize).map(|f| f.object_id),
        };
        id.unwrap_or_default()
    }

    /// A table by id
    pub fn table_by_id(&self, table_id: CatalogTableId) -> Option<&TableDeclaration> {
        self.table_loc_by_id(table_id).and_then(|loc| self.table_declarations.get(loc.index as usize))
    }

    /// The location of a table by id
    pub fn table_loc_by_id(&self, table_id: CatalogTableId) -> Option<TableLoc> {
        if table_id.origin != self.catalog_entry_id {
            return None;
        }
        self.tables_by_id.get(&table_id.object).map(|&index| self.table_loc(index))
    }

    /// Resolve a table by name
    pub fn resolve_table(&self, name: &QualifiedTableName, out: &mut Vec<TableLoc>, limit: usize) {
        if let Some(&i) = self.tables_by_qualified_name.get(&name.key()) {
            out.push(self.table_loc(i));
            return;
        }
        if name.database_name.text.is_empty() {
            if name.schema_name.text.is_empty() {
                self.resolve_table_everywhere(&name.table_name.text, out, limit);
            } else {
                self.resolve_table_in_schema(&name.schema_name.text, &name.table_name.text, out, limit);
            }
        }
    }

    /// The declaration of a table that a statement of the script reads: the last declaration of the name before the
    /// statement. `ALTER` and a new `CREATE` declare a name again. None for a statement before all declarations of the
    /// name, the table is not yet one of the script.
    pub fn table_declared_before(&self, index: usize, statement: u32) -> Option<usize> {
        let name = &self.table_declarations.get(index)?.table_name;
        let same_name = |other: &QualifiedTableName| {
            other.table_name.text == name.table_name.text
                && other.schema_name.text == name.schema_name.text
                && other.database_name.text == name.database_name.text
        };
        self.table_declarations
            .iter()
            .rposition(|t| t.ast_statement_id.is_some_and(|s| s < statement) && same_name(&t.table_name))
    }

    /// Resolve a table by schema and name across databases
    pub fn resolve_table_in_schema(&self, schema_name: &str, table_name: &str, out: &mut Vec<TableLoc>, limit: usize) {
        let lower = (Arc::<str>::from(schema_name), Arc::<str>::from(""));
        for ((schema, _), tables) in self.tables_by_unqualified_schema.range(lower..) {
            if &**schema != schema_name {
                break;
            }
            for &i in tables {
                if self.table_declarations.get(i).is_none_or(|t| &*t.table_name.table_name.text != table_name) {
                    continue;
                }
                out.push(self.table_loc(i));
                if out.len() >= limit {
                    return;
                }
            }
        }
    }

    /// Resolve a table by name only
    pub fn resolve_table_everywhere(&self, table_name: &str, out: &mut Vec<TableLoc>, limit: usize) {
        if let Some(tables) = self.tables_by_unqualified_name.get(table_name) {
            for &i in tables {
                out.push(self.table_loc(i));
                if out.len() >= limit {
                    return;
                }
            }
        }
    }

    /// The table columns with a name
    pub fn resolve_table_columns(&self, column_name: &str, out: &mut Vec<ColumnLoc>) {
        if let Some(columns) = self.table_columns_by_name.get(column_name) {
            out.extend_from_slice(columns);
        }
    }

    /// Resolve a function by name: a name with a database exactly, one with a schema in that schema of any database,
    /// a bare name in every schema. A function has no search path in DashQL, so a bare name matches any schema.
    pub fn resolve_function(&self, name: &QualifiedFunctionName, out: &mut Vec<ObjectLoc>) {
        if !name.database_name.text.is_empty() {
            if let Some(&i) = self.functions_by_qualified_name.get(&name.key()) {
                out.push(ObjectLoc { entry: self.catalog_entry_id, index: i as u32 });
            }
            return;
        }
        let Some(functions) = self.functions_by_unqualified_name.get(&name.function_name.text) else { return };
        for &i in functions {
            let schema = self.function_declarations.get(i).map(|f| &f.function_name.schema_name.text);
            if !name.schema_name.text.is_empty() && schema != Some(&name.schema_name.text) {
                continue;
            }
            out.push(ObjectLoc { entry: self.catalog_entry_id, index: i as u32 });
        }
    }

    /// Index the tables and functions (the first step of `NameResolutionPass::finish`)
    pub fn index_declarations(&mut self) {
        for (i, table) in self.table_declarations.iter().enumerate() {
            self.tables_by_id.insert(table.table_id().object, i);
            let name = &table.table_name;
            // A later declaration of a name replaces an earlier one, a script has one table of a name
            let earlier = self.tables_by_qualified_name.insert(name.key(), i);
            let declare = |tables: &mut Vec<usize>| match earlier
                .and_then(|earlier| tables.iter_mut().find(|t| **t == earlier))
            {
                Some(table) => *table = i,
                None => tables.push(i),
            };
            declare(self.tables_by_unqualified_name.entry(name.table_name.text.clone()).or_default());
            if !name.schema_name.text.is_empty() {
                declare(
                    self.tables_by_unqualified_schema
                        .entry((name.schema_name.text.clone(), name.database_name.text.clone()))
                        .or_default(),
                );
            }
        }
        for (i, function) in self.function_declarations.iter().enumerate() {
            let name = &function.function_name;
            self.functions_by_qualified_name.entry(name.key()).or_insert(i);
            self.functions_by_unqualified_name.entry(name.function_name.text.clone()).or_default().push(i);
        }
    }

    /// Index the columns of all tables by name
    pub fn index_table_columns(&mut self) {
        for (ti, table) in self.table_declarations.iter().enumerate() {
            for (ci, column) in table.table_columns.iter().enumerate() {
                self.table_columns_by_name.entry(column.column_name.text.clone()).or_default().push(ColumnLoc {
                    table: TableLoc { entry: self.catalog_entry_id, index: ti as u32 },
                    column: ci as u32,
                });
            }
        }
    }
}
