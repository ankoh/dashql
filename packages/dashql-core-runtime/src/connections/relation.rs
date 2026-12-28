//! A relation of the catalog of a connection as the page of the connection shows it.

use dashql_core::catalog::QualifiedKey;
use dashql_core::utils::quote_column_name;

use super::{CatalogNameDefaults, ConnectionState};
use crate::catalog_loader::sql::{quote_identifier, ANY_TYPE};

/// The rows that the preview of a relation reads
pub const PREVIEW_ROW_LIMIT: usize = 100;

/// A relation with its columns and the query that previews its rows
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelationDescription {
    /// The qualified name as SQL, only the parts that need quotes have them
    pub qualified_name: String,
    /// The parts of the qualified name between its dots
    pub name_parts: Vec<String>,
    /// The query that reads the first rows
    pub preview_query: String,
    pub columns: Vec<RelationColumn>,
}

/// A column of a relation
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelationColumn {
    pub name: String,
    /// The text of the type, `any` if nothing tells it
    pub column_type: String,
    /// Can it be null? None if nothing tells it
    pub nullable: Option<bool>,
}

/// Describe a relation of the catalog of a connection, none for a relation that the catalog doesn't hold
pub fn describe_relation(connection: &ConnectionState, name: &QualifiedKey) -> Option<RelationDescription> {
    let catalog = connection.catalog().try_borrow().ok()?;
    let table = catalog.table_by_name(name)?;
    let details = connection.details();
    let defaults = details.connector.connector().catalog_name_defaults(details.setup_params.as_ref());
    let (database, schema, relation) = name;
    let parts = [database, schema, relation].into_iter().filter(|part| !part.is_empty());
    let name_parts = parts.map(|part| quote_column_name(part)).collect::<Vec<_>>();
    let columns = table.table_columns.iter();
    Some(RelationDescription {
        qualified_name: name_parts.join("."),
        name_parts,
        preview_query: preview_query(name, &defaults),
        columns: columns
            .map(|column| RelationColumn {
                name: column.column_name.text.to_string(),
                column_type: column.column_type.as_deref().unwrap_or(ANY_TYPE).to_string(),
                nullable: column.nullable,
            })
            .collect(),
    })
}

/// The query that reads the first rows of a relation. The database that unqualified names resolve in is left out: the
/// catalog names it, the engine may know it under another name, e.g. the databases of Salesforce.
fn preview_query((database, schema, relation): &QualifiedKey, defaults: &CatalogNameDefaults) -> String {
    let qualified = !database.is_empty() && **database != *defaults.database_name;
    let database = qualified.then_some(database);
    let parts = database.into_iter().chain([schema, relation]).filter(|part| !part.is_empty());
    let name = parts.map(|part| quote_identifier(part)).collect::<Vec<_>>().join(".");
    format!("select * from {name} limit {PREVIEW_ROW_LIMIT}")
}
