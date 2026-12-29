//! A relation of the catalog of a connection as the page of the connection shows it.

use dashql_core::catalog::QualifiedKey;
use dashql_core::utils::quote_column_name;

use super::{CatalogNameDefaults, ConnectionState};
use crate::catalog_loader::sql::{quote_identifier, ANY_TYPE};

/// The sizes of the samples of a relation that the page offers, in rows. The largest one still fits into the memory of a
/// tab with many columns.
pub const SAMPLE_ROWS: [u32; 5] = [1_000, 5_000, 10_000, 50_000, 100_000];

/// The size of a sample until the user picks another one
pub const DEFAULT_SAMPLE_ROWS: u32 = 10_000;

/// The first rows that a sample may pick its rows from (`SampleStrategy::FirstRows`), at least as many as the largest
/// sample has
pub const FIRST_ROWS: [u32; 4] = [100_000, 1_000_000, 10_000_000, 100_000_000];

/// The first rows that a sample picks its rows from until the user picks others
pub const DEFAULT_FIRST_ROWS: u32 = 1_000_000;

/// How a sample of a relation picks its rows
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SampleStrategy {
    /// Random rows of this many first rows of the relation. It reads no more than those and works on every relation, but
    /// a sample of a larger relation doesn't cover its other rows.
    FirstRows(u32),
    /// `TABLESAMPLE`: random rows of the whole relation without reading the others, on base tables only
    TableSample,
}

/// A relation with its columns and the queries that sample its rows
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelationDescription {
    /// The qualified name as SQL, only the parts that need quotes have them
    pub qualified_name: String,
    /// The parts of the qualified name between its dots
    pub name_parts: Vec<String>,
    /// The samples of its rows: per strategy of the connector one per size of `SAMPLE_ROWS`, the first rows before
    /// `TABLESAMPLE`
    pub samples: Vec<RelationSample>,
    pub columns: Vec<RelationColumn>,
}

/// A random sample of the rows of a relation
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelationSample {
    pub strategy: SampleStrategy,
    /// The rows of the sample, the first rows give some more or fewer
    pub rows: u32,
    /// The query that reads it
    pub query: String,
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
    let connector = details.connector.connector();
    let defaults = connector.catalog_name_defaults(details.setup_params.as_ref());
    let query_name = query_name(name, &defaults);
    let column_names = table.table_columns.iter().map(|column| quote_identifier(&column.column_name.text));
    let column_names = column_names.collect::<Vec<_>>().join(", ");
    let table_sample = connector.samples_table_rows().then_some(SampleStrategy::TableSample);
    let strategies = FIRST_ROWS.into_iter().map(SampleStrategy::FirstRows).chain(table_sample);
    let samples = strategies.flat_map(|strategy| {
        SAMPLE_ROWS.map(|rows| RelationSample {
            strategy,
            rows,
            query: strategy.query(&query_name, &column_names, rows),
        })
    });
    let (database, schema, relation) = name;
    let parts = [database, schema, relation].into_iter().filter(|part| !part.is_empty());
    let name_parts = parts.map(|part| quote_column_name(part)).collect::<Vec<_>>();
    let columns = table.table_columns.iter();
    Some(RelationDescription {
        qualified_name: name_parts.join("."),
        name_parts,
        samples: samples.collect(),
        columns: columns
            .map(|column| RelationColumn {
                name: column.column_name.text.to_string(),
                column_type: column.column_type.as_deref().unwrap_or(ANY_TYPE).to_string(),
                nullable: column.nullable,
            })
            .collect(),
    })
}

impl SampleStrategy {
    /// The query that reads a sample of `rows` rows of a relation, all rows of a smaller one
    fn query(self, relation: &str, columns: &str, rows: u32) -> String {
        match self {
            // The random number is a column of a subquery, since a Hyper evaluates a `random()` of the filter itself once
            // for all rows. The double keeps the share of the rows from being a decimal that rounds to 0.
            SampleStrategy::FirstRows(limit) => {
                format!(
                    "select {columns} from (select {columns}, random() as __sample_key \
                     from (select {columns} from {relation} limit {limit}) l) s \
                     where __sample_key < {rows}e0 / (select count(*) from (select 1 as one from {relation} limit {limit}) l)"
                )
            }
            SampleStrategy::TableSample => format!("select {columns} from {relation} tablesample system ({rows} rows)"),
        }
    }
}

/// The name of a relation in a query. The database that unqualified names resolve in is left out: the
/// catalog names it, the engine may know it under another name, e.g. the databases of Salesforce.
fn query_name((database, schema, relation): &QualifiedKey, defaults: &CatalogNameDefaults) -> String {
    let qualified = !database.is_empty() && **database != *defaults.database_name;
    let database = qualified.then_some(database);
    let parts = database.into_iter().chain([schema, relation]).filter(|part| !part.is_empty());
    parts.map(|part| quote_identifier(part)).collect::<Vec<_>>().join(".")
}
