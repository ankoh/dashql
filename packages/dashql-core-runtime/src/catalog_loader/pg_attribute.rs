//! The columns of the relations of a PostgreSQL catalog, Hyper reads its relations with them.

use arrow_array::RecordBatch;

use super::information_schema::catalog_tables_of_columns;
use super::sql::{quote_identifier, relation_filter};
use super::tables::CatalogTable;
use super::{CatalogLoadError, CatalogQuery};
use crate::connections::RelationName;
use crate::query::QueryType;

/// What a query of `pg_attribute` reads
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PgAttributeScope {
    /// The database to read the catalog of, the default database if none
    pub query_database_name: Option<String>,
    /// The relations, all relations if none
    pub relations: Option<Vec<RelationName>>,
}

/// The query of the columns of relations
pub fn pg_attribute_query_sql(scope: &PgAttributeScope) -> String {
    let pg_catalog = match &scope.query_database_name {
        None => "pg_catalog".to_string(),
        Some(database) => format!("{}.{}", quote_identifier(database), quote_identifier("pg_catalog")),
    };
    let (relations_filter, system_filter) = match &scope.relations {
        Some(relations) => (
            format!("AND {}", relation_filter("n.nspname", "c.relname", relations)),
            // A name without a schema doesn't mean a table of the system
            "AND n.nspname NOT IN ('pg_catalog', 'information_schema')".to_string(),
        ),
        None => (String::new(), String::new()),
    };
    format!(
        "
        SELECT
            n.nspname AS table_schema,
            c.relname AS table_name,
            a.attname AS column_name,
            a.attnum AS ordinal_position,
            pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
            a.attnotnull AS not_null
        FROM {pg_catalog}.pg_class c
        JOIN {pg_catalog}.pg_namespace n ON n.oid = c.relnamespace
        JOIN {pg_catalog}.pg_attribute a ON a.attrelid = c.oid
        WHERE c.relkind IN ('r', 'v', 'm', 'f', 'p')
          AND a.attnum > 0
          AND NOT a.attisdropped
        {relations_filter}
        {system_filter}
        ORDER BY n.nspname, c.relname, a.attnum
    "
    )
}

/// The query of the columns of relations
pub fn pg_attribute_query(scope: &PgAttributeScope) -> CatalogQuery {
    CatalogQuery {
        sql: pg_attribute_query_sql(scope),
        query_type: QueryType::CatalogQueryPgAttribute,
        title: "Query Postgres Schema Columns".to_string(),
        read_timeout: true,
    }
}

/// The tables of the rows of `pg_attribute`, grouped by schema and table, in a database. Rows without a name are
/// skipped.
pub fn catalog_tables_from_pg_attribute(
    batches: &[RecordBatch],
    database_name: &str,
) -> Result<Vec<CatalogTable>, CatalogLoadError> {
    catalog_tables_of_columns(batches, Some(database_name))
}
