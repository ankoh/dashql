//! The catalog of a Hyper connection: the relations of its databases from `pg_attribute`, or from the `_hyper_catalog`
//! of an attached Hyper Cloud database, and its functions from `pg_proc` or, for the embedded Hyper, from the bundled
//! function catalog and the temporary functions of its session in `pg_proc`. A Database.com connection reads the Hyper
//! Cloud database that it attaches.
//!
//! The update queries every database at the same time. A database that fails keeps the relations it had, the others
//! are published. An update that asks about relations only asks the databases they belong to and doesn't touch the
//! functions, an update of the functions reads only them.

use std::collections::{BTreeMap, HashMap, HashSet};

use arrow_array::RecordBatch;
use dashql_buffers::catalog::CatalogDescriptorT;
use futures_util::future::join_all;
use serde_json::Value;

use super::columns::{batches_with_rows, row_count, Integers, Strings};
use super::pg_attribute::{catalog_tables_from_pg_attribute, pg_attribute_query, PgAttributeScope};
use super::pg_proc::{catalog_sql_from_pg_proc, pg_proc_query};
use super::prefetched_hyper_functions::bundled_hyper_functions;
use super::sql::{function_script_header, quote_identifier, relation_filter, ANY_TYPE, HYPER_PG_PROC_SOURCE};
use super::tables::{catalog_tables_of_schema, CatalogTable, ColumnMetadata, SchemaTables};
use super::{CatalogChange, CatalogLoadError, CatalogQuery, CatalogRelations, CatalogSql, CatalogUpdateHost};
use crate::connections::{CatalogUpdateScope, JsonObject, RelationName, Timestamp, DEFAULT_DATABASE_NAME};
use crate::hyper::{attached_databases, AttachedDatabase, HyperProtocol};
use crate::query::QueryType;
use crate::salesforce::SalesforceConnectionParams;

/// The schema of the temporary functions of a session of Hyper
pub(super) const TEMPORARY_SCHEMA: &str = "pg_temp";

/// The query of the relations of a Hyper Cloud database, from its `_hyper_catalog`
pub fn hyper_cloud_catalog_query_sql(database_alias: &str, relations: Option<&[RelationName]>) -> String {
    let database = quote_identifier(database_alias);
    let table = |name: &str| format!("{database}.{}.{}", quote_identifier("_hyper_catalog"), quote_identifier(name));
    let relations = match relations {
        Some(relations) => {
            format!("AND {}", relation_filter("s.schema_name_display", "o.object_name_display", relations))
        }
        None => String::new(),
    };
    format!(
        "
        SELECT
            s.schema_name_display AS schema_name,
            o.object_name_display AS table_name,
            c.column_name_display AS column_name,
            c.ordinal_position AS ordinal_position,
            CAST(c.type_descriptor AS TEXT) AS data_type
        FROM {} d
        JOIN {} s
          ON s.account_id = d.account_id
         AND s.database_id = d.database_id
        JOIN {} o
          ON o.account_id = s.account_id
         AND o.schema_id = s.schema_id
        JOIN {} c
          ON c.account_id = o.account_id
         AND c.object_id = o.object_id
        WHERE o.object_type IN ('ICEBERG_TABLE', 'VIEW')
        {relations}
        ORDER BY
            s.schema_name_display,
            o.object_name_display,
            c.ordinal_position
    ",
        table("databases"),
        table("schemas"),
        table("objects"),
        table("columns"),
    )
}

/// The query of the relations of a Hyper Cloud database
pub fn hyper_cloud_catalog_query(database_alias: &str, relations: Option<&[RelationName]>) -> CatalogQuery {
    CatalogQuery {
        sql: hyper_cloud_catalog_query_sql(database_alias, relations),
        query_type: QueryType::CatalogQueryHyperCloud,
        title: format!("Query Hyper Cloud Catalog ({database_alias})"),
        read_timeout: true,
    }
}

/// The SQL type of a type descriptor of Hyper and if it can be null, `["Numeric",16,6,"nullable"]` is a nullable
/// `numeric(16,6)`. The types are spelled like `format_type` of Hyper does. None for a text that is no descriptor.
pub fn sql_type_of_descriptor(descriptor: &str) -> Option<(String, bool)> {
    sql_type_of_parts(serde_json::from_str::<Value>(descriptor).ok()?.as_array()?)
}

/// The type of a column and if it can be null, from a type descriptor of Hyper or the name of a type. JSON that is no
/// known descriptor is `any`, it never becomes the text of a type.
pub fn read_column_type(text: &str) -> (Option<String>, Option<bool>) {
    match sql_type_of_descriptor(text) {
        Some((data_type, nullable)) => (Some(data_type), Some(nullable)),
        None if text.trim_start().starts_with(['[', '{']) => (Some(ANY_TYPE.to_string()), None),
        None => (Some(text.to_string()), None),
    }
}

/// Read the type descriptors in the tables of a saved catalog, older versions of the app wrote them as types
pub(crate) fn read_saved_type_descriptors(catalog: &mut CatalogDescriptorT) {
    let columns = catalog.tables.iter_mut().flatten().flat_map(|table| table.table_columns.iter_mut().flatten());
    for column in columns {
        let Some(text) = column.column_type.as_deref().filter(|text| text.starts_with(['[', '{'])) else { continue };
        let (column_type, nullable) = read_column_type(text);
        column.column_type = column_type;
        column.nullable = column.nullable.or(nullable);
    }
}

fn sql_type_of_parts(parts: &[Value]) -> Option<(String, bool)> {
    let (parts, nullable) = match parts.split_last() {
        Some((last, parts)) if last == "nullable" => (parts, true),
        _ => (parts, false),
    };
    let (name, args) = parts.split_first()?;
    let args = args
        .iter()
        .map(|arg| match arg {
            Value::Number(modifier) => Some(modifier.to_string()),
            Value::String(name) => Some(name.to_lowercase()),
            Value::Array(element) => sql_type_of_parts(element).map(|(element, _)| element),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?;
    let name = name.as_str()?.to_lowercase();
    let name = match name.as_str() {
        "bool" => "boolean",
        "double" => "double precision",
        "bignumeric" => "numeric",
        "bytes" => "bytea",
        "char1" => "character(1)",
        "char" => "character",
        "varchar" if args.is_empty() => "text",
        "varchar" => "character varying",
        name => name,
    };
    let sql_type = if args.is_empty() { name.to_string() } else { format!("{name}({})", args.join(",")) };
    Some((sql_type, nullable))
}

/// The tables of the rows of the `_hyper_catalog` of a database, named after the database. The catalog can list a
/// column more than once, a table declares it once: the duplicates are dropped with a warning.
pub fn catalog_tables_from_hyper_cloud(
    batches: &[RecordBatch],
    database_name: &str,
) -> Result<(Vec<CatalogTable>, Option<String>), CatalogLoadError> {
    let mut schemas: BTreeMap<String, SchemaTables> = BTreeMap::new();
    let mut seen: HashSet<(String, String, String)> = HashSet::new();
    let mut duplicates = 0usize;
    let mut first_duplicate: Option<String> = None;
    for batch in batches_with_rows(batches) {
        let schema_names = Strings::of(batch, "schema_name")?;
        let table_names = Strings::of(batch, "table_name")?;
        let column_names = Strings::of(batch, "column_name")?;
        let ordinal_positions = Integers::of(batch, "ordinal_position")?;
        let data_types = Strings::of(batch, "data_type")?;
        for row in 0..batch.num_rows() {
            let (Some(schema), Some(table), Some(column)) =
                (schema_names.get(row), table_names.get(row), column_names.get(row))
            else {
                continue;
            };
            if schema.is_empty() || table.is_empty() || column.is_empty() {
                continue;
            }
            let columns = schemas.entry(schema.to_string()).or_default().entry(&table.to_string());
            if !seen.insert((schema.to_string(), table.to_string(), column.to_string())) {
                duplicates += 1;
                if first_duplicate.is_none() {
                    first_duplicate = Some(format!(
                        "schema={schema} table={table} column={column} ordinalPosition={} dataType={}",
                        ordinal_positions.get(row).map_or("null".to_string(), |position| position.to_string()),
                        data_types.get(row).unwrap_or("null"),
                    ));
                }
                continue;
            }
            let (data_type, nullable) = data_types.get(row).map_or((None, None), read_column_type);
            columns.push(ColumnMetadata {
                name: column.to_string(),
                ordinal_position: ordinal_positions.get(row).unwrap_or(columns.len() as i64),
                data_type,
                nullable,
            });
        }
    }
    let warning = first_duplicate.map(|first| {
        format!(
            "Skipping duplicate Hyper Cloud catalog columns: database={database_name} duplicates={duplicates} {first}"
        )
    });
    let mut tables = Vec::new();
    for (schema, schema_tables) in schemas {
        tables.extend(catalog_tables_of_schema(database_name, &schema, schema_tables.into_entries()));
    }
    Ok((tables, warning))
}

/// A database that an update reads
#[derive(Debug, Clone, PartialEq, Eq)]
struct TargetDatabase {
    /// The database that its relations are named with, the alias of an attached database
    database_name: String,
    /// The path
    path: String,
    /// The relations to ask about, all if none
    relations: Option<Vec<RelationName>>,
    /// The query to run, or why the database can't be read
    query: Result<CatalogQuery, String>,
}

impl TargetDatabase {
    /// The name of the database in the errors
    fn label(&self) -> &str {
        if self.database_name.is_empty() {
            &self.path
        } else {
            &self.database_name
        }
    }

    /// Is the database a Hyper Cloud database?
    fn is_cloud(&self) -> bool {
        self.path.starts_with("hyper.cloud")
    }

    /// Read the tables of the database, a full refresh that finds none fails
    async fn read(&self, host: &dyn CatalogUpdateHost) -> Result<Vec<CatalogTable>, String> {
        let batches = host.run_query(self.query.clone()?).await?;
        let full = self.relations.is_none();
        let name = &self.database_name;
        let tables = if self.is_cloud() {
            if full && row_count(&batches) == 0 {
                return Err(format!("Hyper Cloud catalog for {name} returned no relations"));
            }
            let (tables, warning) =
                catalog_tables_from_hyper_cloud(&batches, name).map_err(|error| error.to_string())?;
            if let Some(warning) = warning {
                host.warn(&warning);
            }
            tables
        } else {
            if full && row_count(&batches) == 0 {
                return Err(format!("pg_attribute for {name} returned no relations"));
            }
            catalog_tables_from_pg_attribute(&batches, name).map_err(|error| error.to_string())?
        };
        if full && tables.is_empty() {
            return Err(format!("Catalog for {name} returned no usable relations"));
        }
        Ok(tables)
    }
}

/// An update of the catalog of a Hyper or Database.com connection
#[derive(Debug)]
pub struct HyperCatalogUpdate {
    /// The databases that the update reads
    targets: Vec<TargetDatabase>,
    /// Does the update refresh the whole catalog? It asks about relations otherwise.
    full: bool,
    /// Does the update read only the functions?
    functions_only: bool,
    /// Are the functions read from `pg_proc` instead of the bundled catalog? A Hyper server and Database.com read theirs,
    /// their functions depend on the deployment, e.g. `vector_search`. The embedded Hyper has the bundled ones.
    live_functions: bool,
    /// The database whose `pg_proc` is read, the first of several attached ones
    functions_database: Option<String>,
    /// The time of the refresh in the header of the function script
    updated_at: Timestamp,
}

impl HyperCatalogUpdate {
    /// An update of a Hyper connection with its setup params
    pub(crate) fn of_hyper(setup_params: &JsonObject, scope: CatalogUpdateScope, now: Timestamp) -> Self {
        let live = HyperProtocol::of_params(Some(setup_params)) != HyperProtocol::Wasm;
        Self::new(&attached_databases(setup_params), live, scope, now)
    }

    /// An update of a Database.com connection with its setup params: the Hyper Cloud database it attaches
    pub(crate) fn of_dbcom(setup_params: &JsonObject, scope: CatalogUpdateScope, now: Timestamp) -> Self {
        let database = SalesforceConnectionParams::from_object(setup_params).hyper_cloud_database();
        Self::new(&[database], true, scope, now)
    }

    /// An update of the attached databases, the default database without any. An update of the functions reads no
    /// database.
    pub(crate) fn new(
        attached: &[AttachedDatabase],
        live_functions: bool,
        scope: CatalogUpdateScope,
        now: Timestamp,
    ) -> Self {
        let functions_only = scope == CatalogUpdateScope::Functions;
        let relations = match scope {
            CatalogUpdateScope::All | CatalogUpdateScope::Functions => None,
            CatalogUpdateScope::Relations(relations) => Some(relations),
        };
        // The name of every database, the one to read the catalog of (the default database if none) and the path
        let databases: Vec<(String, Option<String>, String)> = if attached.is_empty() {
            vec![(DEFAULT_DATABASE_NAME.to_string(), None, String::new())]
        } else {
            attached
                .iter()
                .map(|database| {
                    let alias = database.alias.clone().unwrap_or_default();
                    let query_database = Some(alias.clone()).filter(|alias| !alias.is_empty());
                    (alias, query_database, database.path.clone())
                })
                .collect()
        };
        let mut alias_counts: HashMap<String, usize> = HashMap::new();
        for (database_name, ..) in &databases {
            *alias_counts.entry(database_name.clone()).or_default() += 1;
        }
        let targets = databases
            .into_iter()
            .filter_map(|(database_name, query_database_name, path)| {
                let relations = relations.as_ref().map(|relations| {
                    relations
                        .iter()
                        .filter(|relation| relation.database_name == database_name)
                        .cloned()
                        .collect::<Vec<_>>()
                });
                // An update of relations only asks the databases they belong to
                if functions_only || relations.as_ref().is_some_and(Vec::is_empty) {
                    return None;
                }
                let mut target = TargetDatabase { database_name, path, relations, query: Err(String::new()) };
                target.query = if !attached.is_empty() && target.database_name.trim().is_empty() {
                    Err("Attached databases require a non-empty alias for catalog refresh".to_string())
                } else if alias_counts.get(&target.database_name).copied().unwrap_or(0) > 1 {
                    let quoted = serde_json::to_string(&target.database_name).unwrap_or_default();
                    Err(format!("Attached database alias {quoted} is not unique"))
                } else if target.is_cloud() {
                    Ok(hyper_cloud_catalog_query(&target.database_name, target.relations.as_deref()))
                } else {
                    Ok(pg_attribute_query(&PgAttributeScope {
                        query_database_name,
                        relations: target.relations.clone(),
                    }))
                };
                Some(target)
            })
            .collect();
        Self {
            targets,
            full: relations.is_none() && !functions_only,
            functions_only,
            live_functions,
            functions_database: if attached.len() > 1 {
                attached.first().and_then(|database| database.alias.clone())
            } else {
                None
            },
            updated_at: now,
        }
    }

    /// Read the databases at the same time, then the functions of a full refresh
    pub async fn read(&self, host: &dyn CatalogUpdateHost) -> Result<CatalogChange, CatalogLoadError> {
        if self.functions_only {
            return Ok(CatalogChange { functions: Some(self.read_functions(host).await?), ..CatalogChange::default() });
        }
        let (mut databases, mut relations, mut tables, mut failures) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        let answers = join_all(self.targets.iter().map(|target| target.read(host))).await;
        for (target, answer) in self.targets.iter().zip(answers) {
            match answer {
                Ok(read) => {
                    databases.push(target.database_name.clone());
                    relations.extend(target.relations.iter().flatten().cloned());
                    tables.extend(read);
                }
                Err(error) => failures.push(format!("{}: {error}", target.label())),
            }
        }
        let partial_error = (!failures.is_empty()).then(|| failures.join("; "));
        if databases.is_empty() && (self.full || partial_error.is_some()) {
            let failures = partial_error.unwrap_or_default();
            return Err(CatalogLoadError::failed(format!("Failed to refresh every attached database: {failures}")));
        }
        if !self.full {
            // The answer about relations updates them, the rest of the catalog stays
            let relations =
                (!relations.is_empty()).then_some(CatalogRelations::Some { databases: Vec::new(), relations, tables });
            return Ok(CatalogChange { functions: None, relations, partial_error });
        }
        // A database that failed keeps the relations it had
        let relations = match partial_error {
            None => CatalogRelations::All(tables),
            Some(_) => CatalogRelations::Some { databases, relations: Vec::new(), tables },
        };
        Ok(CatalogChange {
            functions: Some(self.read_functions(host).await?),
            relations: Some(relations),
            partial_error,
        })
    }

    /// The functions of the connection. They are all functions of the engine: `pg_proc` or the bundled functions, which
    /// are those of the `pg_proc` of the embedded Hyper (`scripts/update_hyper_functions.mjs`), with the temporary
    /// functions of its session, e.g. those of an installed extension.
    async fn read_functions(&self, host: &dyn CatalogUpdateHost) -> Result<CatalogSql, CatalogLoadError> {
        if !self.live_functions {
            // pg_proc has no types of the parameters of a temporary function of the embedded Hyper, they are declared
            // by their names. That they have no signature is no news, so no warning.
            let query = pg_proc_query(None, Some(TEMPORARY_SCHEMA));
            let batches = host.run_query(query).await.map_err(CatalogLoadError::Failed)?;
            let session = catalog_sql_from_pg_proc(&batches, Some(DEFAULT_DATABASE_NAME))?.sql;
            let mut text = bundled_hyper_functions(self.updated_at);
            if !session.is_empty() {
                text.push_str(&session);
                text.push('\n');
            }
            return Ok(CatalogSql { text, require_functions: true, functions_complete: true });
        }
        let query = pg_proc_query(self.functions_database.as_deref(), None);
        let batches = host.run_query(query).await.map_err(CatalogLoadError::Failed)?;
        let functions = catalog_sql_from_pg_proc(&batches, Some(DEFAULT_DATABASE_NAME))?;
        for skipped in &functions.skipped {
            host.warn(&format!("Skipping unsupported PostgreSQL function signature: {skipped}, declared by its name"));
        }
        Ok(CatalogSql {
            text: format!("{}{}", function_script_header(HYPER_PG_PROC_SOURCE, self.updated_at), functions.sql),
            require_functions: false,
            functions_complete: true,
        })
    }
}
