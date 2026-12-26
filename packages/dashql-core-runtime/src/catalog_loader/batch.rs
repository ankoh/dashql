//! Catalog batches: SQL of the catalog of a connection that the core parses into descriptors before they are published
//! into the connection layer of the catalog.
//!
//! A batch never parses on the catalog it publishes into, it analyzes its scripts on an empty catalog of its own.

use std::collections::HashSet;

use dashql_buffers::analyzer::{FunctionDeclarationT, FunctionParamT};
use dashql_buffers::batch::{DiagnosticSeverity, ProcessingStage};
use dashql_buffers::catalog::CatalogDescriptor;
use dashql_core::batch::check_script;
use dashql_core::catalog::{Catalog, CatalogEntryId, CatalogLayer};
use dashql_core::pack::pack_catalog_descriptor;

use super::hyper::TEMPORARY_SCHEMA;
use super::CatalogLoadError;
use crate::connections::FunctionDescription;

/// SQL of the catalog of a connection, published as a descriptor under an entry id. A script that keeps the text, such
/// as the function script of a connection, gets the text once the descriptor is published.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogBatchEntry {
    /// The entry id to publish the descriptor under
    pub entry_id: CatalogEntryId,
    /// The SQL
    pub text: String,
    /// Must the descriptor declare functions? The function catalog of Hyper never is empty.
    pub require_functions: bool,
    /// Are the functions all functions of the engine? The descriptor says so (`CatalogDescriptor.functions_complete`),
    /// and the analyzer warns about calls of other functions.
    pub functions_complete: bool,
    /// What the host knows of the temporary functions among them
    pub described_functions: Vec<FunctionDescription>,
}

/// A descriptor of a batch, checked and ready to publish
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedDescriptor {
    /// The entry id
    pub entry_id: CatalogEntryId,
    /// The descriptor
    pub descriptor: Vec<u8>,
}

/// A catalog batch
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CatalogBatch {
    pub entries: Vec<CatalogBatchEntry>,
}

impl CatalogBatch {
    /// A batch of entries
    pub fn new(entries: Vec<CatalogBatchEntry>) -> Self {
        Self { entries }
    }

    /// Parse the entries into checked descriptors: every entry analyzes without an error into a descriptor
    pub fn prepare(&self) -> Result<Vec<PreparedDescriptor>, CatalogLoadError> {
        let missing = || CatalogLoadError::failed("Catalog batch did not return a descriptor");
        // The entries share an empty catalog, they never publish declarations to each other
        let catalog = Catalog::new();
        self.entries
            .iter()
            .map(|entry| {
                let checked = check_script(&catalog, &entry.text, ProcessingStage::ANALYZE);
                if let Some(failure) = checked.failure {
                    return Err(CatalogLoadError::failed(failure));
                }
                let error =
                    checked.diagnostics.iter().find(|diagnostic| diagnostic.severity == DiagnosticSeverity::ERROR);
                if let Some(error) = error {
                    return Err(CatalogLoadError::failed(format!("Catalog contains invalid SQL: {}", error.message)));
                }
                let analyzed = checked.script.analyzed.as_deref().ok_or_else(missing)?;
                // No function is no list of the functions of an engine: every call would be unknown
                let descriptor = if entry.functions_complete && !analyzed.entry.function_declarations.is_empty() {
                    let mut declarations = (*analyzed.entry).clone();
                    declarations.functions_complete = true;
                    pack_catalog_descriptor(&declarations)
                } else {
                    pack_catalog_descriptor(&analyzed.entry)
                }
                .map_err(|error| CatalogLoadError::failed(error.message))?;
                let descriptor = describe_functions(descriptor, &entry.described_functions);
                if descriptor.is_empty() {
                    return Err(missing());
                }
                let read = flatbuffers::root::<CatalogDescriptor>(&descriptor)
                    .map_err(|_| CatalogLoadError::failed("Catalog batch returned an invalid descriptor"))?;
                if entry.require_functions && read.function_declarations().is_none_or(|functions| functions.is_empty())
                {
                    return Err(CatalogLoadError::failed("Hyper function catalog is empty"));
                }
                Ok(PreparedDescriptor { entry_id: entry.entry_id, descriptor })
            })
            .collect()
    }
}

/// Declare the temporary functions of a descriptor that the host described with their signatures and descriptions. One
/// that the connection doesn't have stays out, e.g. after a statement dropped it. The SQL of a function has only one
/// declaration of a name without a signature, so the descriptions replace all declarations of their name.
fn describe_functions(descriptor: Vec<u8>, described: &[FunctionDescription]) -> Vec<u8> {
    if described.is_empty() {
        return descriptor;
    }
    let Ok(read) = flatbuffers::root::<CatalogDescriptor>(&descriptor) else { return descriptor };
    let mut catalog = read.unpack();
    let mut declared: HashSet<String> = HashSet::new();
    let mut functions = Vec::new();
    for function in catalog.function_declarations.take().unwrap_or_default() {
        let name = function.function_name.as_deref();
        let temporary = name.and_then(|name| name.schema_name.as_deref()) == Some(TEMPORARY_SCHEMA);
        let name = name.and_then(|name| name.function_name.clone()).unwrap_or_default();
        let same_name: Vec<&FunctionDescription> =
            described.iter().filter(|described| temporary && described.name == name).collect();
        if same_name.is_empty() {
            functions.push(function);
        } else if declared.insert(name) {
            functions.extend(same_name.into_iter().map(|described| describe_function(&function, described)));
        }
    }
    catalog.function_declarations = Some(functions);
    let mut builder = flatbuffers::FlatBufferBuilder::new();
    let root = catalog.pack(&mut builder);
    builder.finish(root, None);
    builder.finished_data().to_vec()
}

/// The declaration of a function with what the host knows of it
fn describe_function(function: &FunctionDeclarationT, described: &FunctionDescription) -> FunctionDeclarationT {
    let text = |text: &str| (!text.is_empty()).then(|| text.to_string());
    let mut function = function.clone();
    function.description = text(&described.description);
    // A catalog takes no parameters of the same name, the name of the function is enough then
    let mut names = HashSet::new();
    if !described.parameters.iter().all(|parameter| names.insert(&parameter.name)) {
        return function;
    }
    function.return_type = text(&described.returns).or_else(|| Some("any".to_string()));
    let params = described.parameters.iter().map(|parameter| {
        let mut param = FunctionParamT::default();
        param.ast_node_id = u32::MAX;
        param.param_name = Some(parameter.name.clone());
        param.param_type = text(&parameter.data_type).or_else(|| Some("any".to_string()));
        param.description = text(&parameter.description);
        param.is_optional = parameter.optional;
        param
    });
    function.params = Some(params.collect());
    function
}

/// Publish prepared descriptors into the connection layer of a catalog, in order. A failure stops the publication,
/// the descriptors before it stay published.
pub fn publish_prepared(catalog: &mut Catalog, prepared: &[PreparedDescriptor]) -> Result<(), CatalogLoadError> {
    for descriptor in prepared {
        catalog.replace_descriptor(descriptor.entry_id, CatalogLayer::CONNECTION, &descriptor.descriptor)?;
    }
    Ok(())
}

/// Process and publish a batch right away, e.g. the catalog files of a restored connection. The scripts of the entries
/// get their texts from the caller once this succeeded.
pub fn publish_catalog_batch_sync(catalog: &mut Catalog, batch: &CatalogBatch) -> Result<(), CatalogLoadError> {
    publish_prepared(catalog, &batch.prepare()?)
}
