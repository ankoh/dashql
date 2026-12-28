//! Catalog entries backed by a catalog descriptor.

use super::entry::*;
use super::ids::*;
use super::Catalog;
use crate::error::{Error, Result};
use crate::utils::quote_identifier;
use dashql_buffers::analyzer::NameTag;
use dashql_buffers::catalog::{CatalogDescriptor, CatalogDescriptorT};
use dashql_parser::span::TextSpan;
use std::collections::BTreeSet;
use std::sync::Arc;

/// A name of a descriptor entry
#[derive(Clone, Debug)]
pub struct DescriptorName {
    /// The name text
    pub text: Arc<str>,
    /// The name tags
    pub tags: u8,
    /// How often the name is registered by the descriptor
    pub occurrences: u32,
}

/// Declarations imported from a valid `CatalogDescriptor`
#[derive(Debug)]
pub struct DescriptorEntry {
    /// The declarations of the entry, shared with the analyzed scripts that depend on it
    pub entry: Arc<CatalogEntryData>,
    /// The names in registration order
    pub names: Vec<DescriptorName>,
    /// The objects the names resolve to, in registration order
    pub name_objects: Vec<(NameId, CatalogObjectRef)>,
    /// The descriptor
    pub descriptor: CatalogDescriptorT,
    /// The name search index, built on first use
    name_search_index: std::sync::OnceLock<super::NameSearchIndex>,
}

fn invalid(message: &str) -> Error {
    Error::invalid_argument(message)
}

/// Render a qualified name, skipping its empty leading parts
fn qualified_name(parts: &[&str]) -> String {
    let first = parts.iter().position(|p| !p.is_empty()).unwrap_or(parts.len().saturating_sub(1));
    parts.iter().skip(first).map(|p| quote_identifier(p)).collect::<Vec<_>>().join(".")
}

/// A text of a descriptor, empty without one
fn text(value: &Option<String>) -> &str {
    value.as_deref().unwrap_or("")
}

/// Validate a name or type text
fn validate_text(text: Option<&str>, required: bool) -> Result<()> {
    let value = text.unwrap_or("");
    if (required && value.is_empty()) || value.contains('\0') {
        return Err(invalid("invalid catalog descriptor name or type"));
    }
    Ok(())
}

/// Read the bytes of a descriptor
pub fn read_descriptor(bytes: &[u8]) -> Result<CatalogDescriptorT> {
    let descriptor = if bytes.is_empty() { None } else { flatbuffers::root::<CatalogDescriptor>(bytes).ok() };
    descriptor.map(|d| d.unpack()).ok_or_else(|| invalid("invalid CatalogDescriptor FlatBuffer"))
}

/// Check the names and types of a descriptor
pub fn validate_descriptor(descriptor: &CatalogDescriptorT) -> Result<()> {
    let mut table_names = BTreeSet::new();
    if let Some(tables) = &descriptor.tables {
        for table in tables {
            let name = table.table_name.as_ref().ok_or_else(|| invalid("missing descriptor table name"))?;
            validate_text(name.database_name.as_deref(), false)?;
            validate_text(name.schema_name.as_deref(), false)?;
            validate_text(name.table_name.as_deref(), true)?;
            let key = (text(&name.database_name), text(&name.schema_name), text(&name.table_name));
            if !table_names.insert(key) {
                let table = qualified_name(&[key.0, key.1, key.2]);
                return Err(invalid(&format!("duplicate descriptor table name {table}")));
            }
            let mut columns = BTreeSet::new();
            if let Some(values) = &table.table_columns {
                for column in values {
                    validate_text(column.column_name.as_deref(), true)?;
                    let column_name = text(&column.column_name);
                    if !columns.insert(column_name) {
                        let table = qualified_name(&[key.0, key.1, key.2]);
                        let column = quote_identifier(column_name);
                        return Err(invalid(&format!("duplicate descriptor column name {column} in table {table}")));
                    }
                }
            }
        }
    }
    if let Some(functions) = &descriptor.function_declarations {
        for function in functions {
            let function_name =
                function.function_name.as_ref().ok_or_else(|| invalid("missing descriptor function name"))?;
            validate_text(function_name.database_name.as_deref(), false)?;
            validate_text(function_name.schema_name.as_deref(), false)?;
            validate_text(function_name.function_name.as_deref(), true)?;
            validate_text(function.return_type.as_deref(), true)?;
            let mut params = BTreeSet::new();
            if let Some(values) = &function.params {
                for param in values {
                    validate_text(param.param_name.as_deref(), false)?;
                    validate_text(param.param_type.as_deref(), true)?;
                    let name = text(&param.param_name);
                    if !name.is_empty() && !params.insert(name) {
                        let qualified = qualified_name(&[
                            text(&function_name.database_name),
                            text(&function_name.schema_name),
                            text(&function_name.function_name),
                        ]);
                        let param = quote_identifier(name);
                        return Err(invalid(&format!(
                            "duplicate descriptor parameter name {param} in function {qualified}"
                        )));
                    }
                }
            }
        }
    }
    Ok(())
}

impl DescriptorEntry {
    /// The name search index
    pub fn name_search_index(&self) -> &super::NameSearchIndex {
        self.name_search_index.get_or_init(|| {
            let mut names: Vec<super::IndexedName> = self
                .names
                .iter()
                .map(|n| super::IndexedName {
                    text: n.text.clone(),
                    occurrences: n.occurrences,
                    location: Default::default(),
                    tags: NameTag(n.tags),
                    objects: Vec::new(),
                })
                .collect();
            for &(name, object) in &self.name_objects {
                if let Some(name) = names.get_mut(name as usize) {
                    name.objects.push(object);
                }
            }
            super::NameSearchIndex::new(names)
        })
    }

    /// Import a descriptor
    pub fn new(catalog: &Catalog, id: CatalogEntryId, descriptor: CatalogDescriptorT) -> Result<Self> {
        validate_descriptor(&descriptor)?;
        let mut out = DescriptorEntry {
            entry: Arc::new(CatalogEntryData::new(id)),
            names: Vec::new(),
            name_objects: Vec::new(),
            descriptor: CatalogDescriptorT::default(),
            name_search_index: Default::default(),
        };
        Arc::make_mut(&mut out.entry).functions_complete = descriptor.functions_complete;
        let mut names_by_text = std::collections::HashMap::<Arc<str>, NameId>::new();
        let mut register = |out: &mut DescriptorEntry, name: &str, tag: NameTag| -> Name {
            // The keys of `names_by_text` are the texts of `out.names`
            let (id, text) = match names_by_text.get_key_value(name) {
                Some((text, &id)) => {
                    if let Some(name) = out.names.get_mut(id as usize) {
                        name.tags |= tag.0;
                        name.occurrences += 1;
                    }
                    (id, text.clone())
                }
                None => {
                    let id = out.names.len() as NameId;
                    let text: Arc<str> = Arc::from(name);
                    out.names.push(DescriptorName { text: text.clone(), tags: tag.0, occurrences: 1 });
                    names_by_text.insert(text.clone(), id);
                    (id, text)
                }
            };
            Name { entry: out.entry.catalog_entry_id, id, text }
        };
        let register_schema = |out: &mut DescriptorEntry, database: &Name, schema: &Name| -> CatalogSchemaId {
            let entry = Arc::make_mut(&mut out.entry);
            // The maps by name index the references of the entry
            let db_id =
                match entry.databases_by_name.get(&database.text).and_then(|&i| entry.database_references.get(i)) {
                    Some(db) => db.database_id,
                    None => {
                        let db_id = catalog.reserve_database_id(&database.text);
                        entry
                            .database_references
                            .push(DatabaseReference { database_id: db_id, database_name: database.text.clone() });
                        let index = entry.database_references.len() - 1;
                        entry.databases_by_name.insert(database.text.clone(), index);
                        out.name_objects.push((database.id, CatalogObjectRef::Database(db_id)));
                        db_id
                    }
                };
            let key = (database.text.clone(), schema.text.clone());
            if let Some(schema) =
                entry.schemas_by_qualified_name.get(&key).and_then(|&i| entry.schema_references.get(i))
            {
                return schema.schema_id;
            }
            let schema_id = catalog.reserve_schema_id(&database.text, &schema.text, db_id);
            entry.schema_references.push(SchemaReference {
                schema_id,
                database_name: database.text.clone(),
                schema_name: schema.text.clone(),
            });
            let index = entry.schema_references.len() - 1;
            entry.schemas_by_qualified_name.insert(key, index);
            out.name_objects.push((schema.id, CatalogObjectRef::Schema(schema_id)));
            schema_id
        };

        // The ids are keyed by name and occurrence, so a table keeps its id when the descriptor of the
        // entry is replaced with one that declares it at another position
        let mut table_occurrences: std::collections::HashMap<QualifiedKey, u32> = Default::default();
        let mut function_occurrences: std::collections::HashMap<QualifiedKey, u32> = Default::default();
        let next_occurrence = |occurrences: &mut std::collections::HashMap<QualifiedKey, u32>, key: &QualifiedKey| {
            let occurrence = occurrences.entry(key.clone()).or_insert(0);
            *occurrence += 1;
            *occurrence - 1
        };
        if let Some(tables) = &descriptor.tables {
            for source in tables {
                // A table without a name can't be referenced, the descriptor skips it
                let Some(name) = &source.table_name else { continue };
                let db = register(&mut out, text(&name.database_name), NameTag::DATABASE_NAME);
                let schema = register(&mut out, text(&name.schema_name), NameTag::SCHEMA_NAME);
                let table_name = register(&mut out, text(&name.table_name), NameTag::TABLE_NAME);
                let schema_id = register_schema(&mut out, &db, &schema);
                let table_index = out.entry.table_declarations.len();
                let qualified_name = QualifiedTableName {
                    ast_node_id: None,
                    database_name: db.clone(),
                    schema_name: schema.clone(),
                    table_name: table_name.clone(),
                };
                let key = qualified_name.key();
                let table_id = catalog.reserve_table_id(id, &key, next_occurrence(&mut table_occurrences, &key));
                let mut table = TableDeclaration::new(schema_id, table_id, qualified_name);
                let mut column_occurrences: std::collections::HashMap<Arc<str>, u32> = Default::default();
                table.location = source.location.as_ref().map(|l| TextSpan::new(l.offset, l.length));
                let table_loc = TableLoc { entry: id, index: table_index as u32 };
                out.name_objects.push((table_name.id, CatalogObjectRef::Table(table_loc)));
                if let Some(columns) = &source.table_columns {
                    for source_column in columns {
                        let column_name = register(&mut out, text(&source_column.column_name), NameTag::COLUMN_NAME);
                        let ordinal = table.table_columns.len() as u32;
                        let column_loc = ColumnLoc { table: table_loc, column: ordinal };
                        out.name_objects.push((column_name.id, CatalogObjectRef::Column(column_loc)));
                        table.table_columns_by_name.entry(column_name.text.clone()).or_insert(ordinal as usize);
                        Arc::make_mut(&mut out.entry)
                            .table_columns_by_name
                            .entry(column_name.text.clone())
                            .or_default()
                            .push(ColumnLoc {
                                table: TableLoc { entry: id, index: table_index as u32 },
                                column: ordinal,
                            });
                        table.table_columns.push(TableColumn {
                            column_id: {
                                let occurrence = column_occurrences.entry(column_name.text.clone()).or_insert(0);
                                *occurrence += 1;
                                catalog.reserve_column_id(table_id, &column_name.text, *occurrence - 1)
                            },
                            ast_node_id: None,
                            column_name,
                            column_type: source_column.column_type.as_deref().map(Arc::from),
                            nullable: source_column.nullable,
                            location: source_column.location.as_ref().map(|l| TextSpan::new(l.offset, l.length)),
                        });
                    }
                }
                let entry = Arc::make_mut(&mut out.entry);
                entry.tables_by_id.insert(table_id.object, table_index);
                entry.tables_by_qualified_name.entry(table.table_name.key()).or_insert(table_index);
                entry.tables_by_unqualified_name.entry(table_name.text.clone()).or_default().push(table_index);
                entry
                    .tables_by_unqualified_schema
                    .entry((schema.text.clone(), db.text.clone()))
                    .or_default()
                    .push(table_index);
                entry.table_declarations.push(table);
            }
        }
        if let Some(functions) = &descriptor.function_declarations {
            for source in functions {
                // A function without a name can't be called, the descriptor skips it
                let Some(name) = &source.function_name else { continue };
                let db = register(&mut out, text(&name.database_name), NameTag::DATABASE_NAME);
                let schema = register(&mut out, text(&name.schema_name), NameTag::SCHEMA_NAME);
                let function_name = register(&mut out, text(&name.function_name), NameTag::FUNCTION_NAME);
                let schema_id = register_schema(&mut out, &db, &schema);
                let function_index = out.entry.function_declarations.len();
                let key = (db.text.clone(), schema.text.clone(), function_name.text.clone());
                let function_id =
                    catalog.reserve_function_id(id, &key, next_occurrence(&mut function_occurrences, &key));
                let mut params = Vec::new();
                if let Some(values) = &source.params {
                    for param in values {
                        let param_name = register(&mut out, text(&param.param_name), NameTag::NONE);
                        params.push(FunctionParam {
                            ast_node_id: None,
                            param_name,
                            param_type: Arc::from(text(&param.param_type)),
                            description: Arc::from(text(&param.description)),
                            is_optional: param.is_optional,
                        });
                    }
                }
                let function = FunctionDeclaration {
                    function_id,
                    catalog_schema_id: schema_id,
                    is_aggregate: source.is_aggregate,
                    ast_node_id: None,
                    ast_statement_id: None,
                    function_name: QualifiedFunctionName {
                        ast_node_id: None,
                        database_name: db,
                        schema_name: schema,
                        function_name,
                    },
                    params,
                    return_type: Arc::from(text(&source.return_type)),
                    description: Arc::from(text(&source.description)),
                    location: source.location.as_ref().map(|l| TextSpan::new(l.offset, l.length)),
                };
                out.name_objects.push((
                    function.function_name.function_name.id,
                    CatalogObjectRef::Function(FunctionLoc { entry: id, index: function_index as u32 }),
                ));
                let entry = Arc::make_mut(&mut out.entry);
                entry.functions_by_qualified_name.entry(function.function_name.key()).or_insert(function_index);
                entry
                    .functions_by_unqualified_name
                    .entry(function.function_name.function_name.text.clone())
                    .or_default()
                    .push(function_index);
                entry.function_declarations.push(function);
            }
        }
        out.descriptor = descriptor;
        Ok(out)
    }
}
