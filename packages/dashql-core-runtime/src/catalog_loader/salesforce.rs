//! The catalog of a Salesforce Data Cloud connection: the relations of the Data Cloud metadata (`/ssot/metadata`) in
//! `lakehouse.public` and the bundled function catalog of Hyper. A Salesforce catalog only refreshes in full, nothing
//! that runs on it changes relations.
//!
//! The update asks for a fresh channel, sends the metadata requests of its data space with the tokens of the channel
//! and reads the responses, a request that failed is a warning as long as one succeeded. The relations stay as they
//! were whichever step fails, the functions are published first.

use serde_json::Value;

use super::prefetched_hyper_functions::PREFETCHED_HYPER_FUNCTIONS_SQL;
use super::tables::{catalog_tables_of_schema, CatalogTable, ColumnMetadata, Groups};
use super::{CatalogChange, CatalogLoadError, CatalogRelations, CatalogSql, CatalogUpdateHost};
use crate::connections::{ConnectionChannel, SALESFORCE_CATALOG_DATABASE, SALESFORCE_CATALOG_SCHEMA};
use crate::salesforce::api::{
    get_salesforce_data_space, read_salesforce_metadata_response, salesforce_metadata_requests,
    SALESFORCE_METADATA_ENTITY_TYPES, SALESFORCE_METADATA_FAILED,
};
use crate::salesforce::{SalesforceTokens, SharedSalesforceChannel};

/// The SQL type of a field of the metadata, which names types of Data Cloud like `Text`, `STRING` or `DATE_TIME`. The
/// metadata tells no precision. A type without a counterpart keeps its name.
fn sql_type_of_field(field_type: &str) -> String {
    let name: String = field_type.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase();
    let sql_type = match name.as_str() {
        "text" | "string" | "email" | "phone" | "url" => "text",
        "number" | "percent" => "numeric",
        "datetime" => "timestamptz",
        "date" => "date",
        "boolean" => "boolean",
        _ => return field_type.to_string(),
    };
    sql_type.to_string()
}

/// The relations of the entities of the Data Cloud metadata, `[{"name": ..., "fields": [{"name": ..., "type": ...}]}]`,
/// in `lakehouse.public`. A later entity of a name replaces an earlier one. Fails if the metadata names no column.
pub fn catalog_tables_from_salesforce_metadata(entities: &[Value]) -> Result<Vec<CatalogTable>, CatalogLoadError> {
    let mut tables: Groups<String, Vec<ColumnMetadata>> = Groups::new();
    for entity in entities {
        let Some(name) = entity.get("name").and_then(Value::as_str) else {
            continue;
        };
        let fields = entity.get("fields").and_then(Value::as_array);
        let columns = fields
            .into_iter()
            .flatten()
            .filter_map(|field| {
                let name = field.get("name").and_then(Value::as_str)?;
                Some((name, field.get("type").and_then(Value::as_str)))
            })
            .enumerate()
            .map(|(position, (name, data_type))| ColumnMetadata {
                name: name.to_string(),
                ordinal_position: position as i64,
                data_type: data_type.map(sql_type_of_field),
                nullable: None,
            })
            .collect();
        *tables.entry(&name.to_string()) = columns;
    }
    let tables = tables.into_entries();
    let column_count: usize = tables.iter().map(|(_, columns)| columns.len()).sum();
    if tables.is_empty() || column_count == 0 {
        return Err(CatalogLoadError::failed("Salesforce metadata returned no usable catalog relations"));
    }
    Ok(catalog_tables_of_schema(SALESFORCE_CATALOG_DATABASE, SALESFORCE_CATALOG_SCHEMA, tables))
}

/// The Salesforce channel with the tokens to read the metadata with
fn salesforce_channel(channel: Option<&ConnectionChannel>) -> Result<&SharedSalesforceChannel, CatalogLoadError> {
    let missing = || CatalogLoadError::failed("Salesforce core access token is missing");
    let channel = channel.and_then(ConnectionChannel::salesforce).ok_or_else(missing)?;
    let core = channel.tokens().core;
    if core.access_token.is_empty() || core.instance_url.as_deref().is_none_or(str::is_empty) {
        return Err(missing());
    }
    Ok(channel)
}

/// Read the catalog of a Salesforce Data Cloud connection
pub async fn read_salesforce_catalog(host: &dyn CatalogUpdateHost) -> Result<CatalogChange, CatalogLoadError> {
    let channel = host.fresh_channel().await.map_err(CatalogLoadError::Failed)?;
    let tokens = salesforce_channel(channel.as_ref())?.tokens();
    let tables = catalog_tables_from_salesforce_metadata(&read_metadata(host, &tokens).await?)?;
    let functions = CatalogSql {
        text: PREFETCHED_HYPER_FUNCTIONS_SQL.to_string(),
        require_functions: true,
        // Data 360 runs a Hyper of its own, the functions of the embedded Hyper are not all of its functions
        functions_complete: false,
    };
    Ok(CatalogChange {
        functions: Some(functions),
        relations: Some(CatalogRelations::All(tables)),
        partial_error: None,
    })
}

/// The entities of the metadata of the data space of the tokens, one request per entity type, all sent at once. A
/// request that failed is a warning, the update fails only if every one did.
async fn read_metadata(
    host: &dyn CatalogUpdateHost,
    tokens: &SalesforceTokens,
) -> Result<Vec<Value>, CatalogLoadError> {
    let data_space = get_salesforce_data_space(&tokens.data_cloud);
    let requests = salesforce_metadata_requests(&tokens.core, &data_space);
    let responses = host.fetch(requests).await;
    let mut answered = false;
    let mut entities = Vec::new();
    for (entity_type, response) in SALESFORCE_METADATA_ENTITY_TYPES.iter().zip(responses) {
        match response.and_then(|response| read_salesforce_metadata_response(&response)) {
            Ok(items) => {
                answered = true;
                entities.extend(items);
            }
            Err(error) => host.warn(&format!(
                "Salesforce metadata request failed: {entity_type} of data space {data_space}: {error}"
            )),
        }
    }
    if answered {
        Ok(entities)
    } else {
        Err(CatalogLoadError::failed(SALESFORCE_METADATA_FAILED))
    }
}
