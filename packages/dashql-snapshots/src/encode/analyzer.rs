//! The analyzer snapshots.

use super::visualize::{encode_dashboard_spec, encode_kpi_spec};
use super::{encode_location_text, object_id_text, Map};
use crate::trim_input;
use crate::yaml::{string, YamlExt};
use dashql_buffers::parser::{Node as AstNode, SymbolSpan};
use dashql_core::analyzer::*;
use dashql_core::capabilities::Capabilities;
use dashql_core::catalog::{Catalog, CatalogLayer, CatalogSchemaId, CatalogTableId, ColumnLoc, TableDeclaration};
use dashql_core::touched_relations::touched_relations_of_statement;
use dashql_core::visualize::pack_kpi_spec;
use dashql_parser::parser::context::resolve_text_span;
use dashql_parser::parser::parse;
use dashql_parser::scanner::scan;
use dashql_parser::span::TextSpan;
use std::sync::Arc;
use yaml_rust2::Yaml;

/// Encodes an analyzed script into a snapshot node
struct Encoder<'a> {
    /// The analyzed script
    script: &'a AnalyzedScript,
    /// The script text
    text: &'a str,
}

impl Encoder<'_> {
    fn resolve(&self, span: SymbolSpan) -> TextSpan {
        let scanned = &self.script.parsed.scanned;
        resolve_text_span(&scanned.text, &scanned.symbols, span)
    }

    fn node(&self, node_id: u32) -> &AstNode {
        &self.script.parsed.nodes[node_id as usize]
    }

    /// The statement of an item, left out in scripts with a single statement
    fn statement_id(&self, map: &mut Map, statement: u32) {
        if self.script.parsed.statements.len() > 1 {
            map.int("statement-id", statement as i64);
        }
    }

    fn location(&self, map: &mut Map, node_id: u32, key: &str) {
        let span = self.resolve(*self.node(node_id).symbol_span());
        encode_location_text(map, self.text, span.offset, span.length, key);
    }
}

/// `db.schema.origin:table`
pub fn table_catalog_id(schema: CatalogSchemaId, table: CatalogTableId) -> String {
    format!("{}.{}.{}", schema.database, schema.schema, object_id_text(table.origin, table.object))
}

fn encode_tables(e: &Encoder, tables: &[TableDeclaration]) -> Yaml {
    let items = tables
        .iter()
        .map(|table| {
            let id = table_catalog_id(table.catalog_schema_id, table.table_id);
            let mut m = Map::new();
            m.text("catalog-id", &id);
            m.text("name", &table.table_name.table_name.text);
            e.location(&mut m, table.ast_node_id.unwrap_or(0), "text");
            let columns = table
                .table_columns
                .iter()
                .map(|column| {
                    let mut c = Map::new();
                    c.text("catalog-id", &format!("{id}.{}", column.column_id));
                    let name = &column.column_name.text;
                    c.text("name", if name.is_empty() { "?" } else { name });
                    if let Some(node_id) = column.ast_node_id {
                        e.location(&mut c, node_id, "text");
                    }
                    c.into_yaml()
                })
                .collect();
            m.insert("columns", Yaml::Array(columns));
            m.into_yaml()
        })
        .collect();
    Yaml::Array(items)
}

/// The relations that the statements create or drop, named as written
fn encode_touched_relations(script: &AnalyzedScript) -> Option<Yaml> {
    let items: Vec<Yaml> = (0..script.parsed.statements.len())
        .flat_map(|statement_id| {
            touched_relations_of_statement(&script.parsed, statement_id).into_iter().map(move |relation| {
                let name: Vec<&str> = [&relation.database_name, &relation.schema_name, &relation.table_name]
                    .into_iter()
                    .flatten()
                    .map(String::as_str)
                    .collect();
                let mut m = Map::new();
                m.int("statement-id", statement_id as i64);
                m.text("name", &name.join("."));
                m.into_yaml()
            })
        })
        .collect();
    (!items.is_empty()).then(|| Yaml::Array(items))
}

/// Encode the catalog script of a case, only its errors.
/// Its declarations show in the cases that analyze the DDL as their main script, and the main script shows what
/// resolves into them.
pub fn encode_catalog_script(script: &AnalyzedScript) -> Yaml {
    let e = Encoder { script, text: &script.parsed.scanned.text };
    let mut out = Map::new();
    out.insert("errors", encode_errors(&e));
    out.into_yaml()
}

fn encode_errors(e: &Encoder) -> Yaml {
    let errors = e
        .script
        .errors
        .iter()
        .map(|error| {
            let mut m = Map::new();
            m.text("type", error.error_type.variant_name().unwrap_or(""));
            // Only non-default (WARNING) severities are dumped
            if error.severity != dashql_buffers::analyzer::AnalyzerErrorSeverity::ERROR {
                m.text("severity", error.severity.variant_name().unwrap_or(""));
            }
            m.text("message", &error.message);
            let span = match error.symbol_span {
                Some(span) => e.resolve(span),
                None => error.text_span.unwrap_or_default(),
            };
            encode_location_text(&mut m, e.text, span.offset, span.length, "text");
            m.into_yaml()
        })
        .collect();
    Yaml::Array(errors)
}

/// Encode the main script of a case, the name scopes are encoded if its catalog is given
pub fn encode_script(script: &AnalyzedScript, scope_catalog: Option<&Catalog>) -> Yaml {
    let e = Encoder { script, text: &script.parsed.scanned.text };
    let entry_id = script.catalog_entry_id();
    let mut out = Map::new();
    out.int("catalog-id", entry_id as i64);

    // Local declarations
    if !script.entry.table_declarations.is_empty() {
        out.insert("tables", encode_tables(&e, &script.entry.table_declarations));
    }
    if let Some(relations) = encode_touched_relations(script) {
        out.insert("touched-relations", relations);
    }
    out.insert("errors", encode_errors(&e));

    // The transactions, by the statements that begin and end them
    if !script.transactions.is_empty() {
        let blocks = script
            .transactions
            .iter()
            .map(|block| {
                let mut m = Map::new();
                m.int("begin", block.begin as i64);
                if let Some(end) = block.end {
                    m.int("end", end as i64);
                }
                m.into_yaml()
            })
            .collect();
        out.insert("transactions", Yaml::Array(blocks));
    }

    // Table references
    if !script.table_references.is_empty() {
        let items = script
            .table_references
            .iter()
            .map(|table_ref| {
                let mut m = Map::new();
                if let Some(relation) = &table_ref.inner {
                    match &relation.resolved_table {
                        None if relation.resolved_cte.is_some() => {
                            m.text("type", "name/cte");
                        }
                        None => {
                            m.text("type", "name/unresolved");
                        }
                        Some(resolved) => {
                            let table_id = resolved.catalog_table_id;
                            let internal = table_id.origin == entry_id;
                            m.text("type", if internal { "name/internal" } else { "name/catalog" });
                            m.text(
                                "catalog-id",
                                &table_catalog_id(resolved.catalog_schema_id, resolved.catalog_table_id),
                            );
                        }
                    }
                }
                if let Some(statement) = table_ref.ast_statement_id {
                    e.statement_id(&mut m, statement);
                }
                if table_ref.role == TableRole::Write {
                    m.text("role", "write");
                }
                e.location(&mut m, table_ref.ast_node_id, "text");
                m.into_yaml()
            })
            .collect();
        out.insert("table-refs", Yaml::Array(items));
    }

    // INSERT statements
    if !script.insert_statements.is_empty() {
        let items = script
            .insert_statements
            .iter()
            .map(|insert| {
                let mut m = Map::new();
                if let Some(statement) = insert.ast_statement_id {
                    e.statement_id(&mut m, statement);
                }
                let target = &script.table_references[insert.target as usize];
                m.int("target-ref", target.table_reference_id as i64);
                if let Some(source) = insert.source_ast_node_id {
                    e.location(&mut m, source, "source");
                }
                if insert.default_values {
                    m.insert("default-values", Yaml::Boolean(true));
                }
                if insert.returning {
                    m.insert("returning", Yaml::Boolean(true));
                }
                if !insert.target_columns.is_empty() {
                    let columns = insert
                        .target_columns
                        .iter()
                        .map(|column| {
                            let mut c = Map::new();
                            c.text("name", &column.column_name.text);
                            c.insert("resolved", Yaml::Boolean(column.resolved.is_some()));
                            c.into_yaml()
                        })
                        .collect();
                    m.insert("columns", Yaml::Array(columns));
                }
                m.into_yaml()
            })
            .collect();
        out.insert("inserts", Yaml::Array(items));
    }

    // Expressions
    if !script.expressions.is_empty() {
        let items = script
            .expressions
            .iter()
            .enumerate()
            .map(|(i, expr)| {
                let mut m = Map::new();
                m.int("id", i as i64);
                match &expr.inner {
                    ExpressionInner::ColumnRef(column_ref) => {
                        if !column_ref.resolved.is_resolved() {
                            m.text("type", "colref/unresolved");
                        } else {
                            match &column_ref.resolved_ids {
                                // The whole row of the FROM item
                                None if column_ref.resolved == ColumnResolution::WholeRow => {
                                    m.text("type", "colref/row");
                                }
                                None => {
                                    m.text("type", "colref/local");
                                    // A local column is an output column of a scope without a catalog column behind it
                                    if let ColumnResolution::ScopeColumn { scope, column } = column_ref.resolved {
                                        m.int("scope", scope as i64);
                                        m.int("column", column as i64);
                                    }
                                }
                                Some(ids) => {
                                    let internal = ids.catalog_table_id.origin == entry_id;
                                    m.text("type", if internal { "colref/internal" } else { "colref/catalog" });
                                    let table_id = table_catalog_id(ids.catalog_schema_id, ids.catalog_table_id);
                                    m.text("catalog", &format!("{table_id}.{}", ids.column_id));
                                }
                            }
                            // The FROM item that the column ref reads, none for an output column of the own scope
                            if let Some(source) = column_ref.resolved_source {
                                e.location(&mut m, source, "source");
                            }
                        }
                    }
                    ExpressionInner::FunctionCall(call) => {
                        m.text("type", "function");
                        match &call.function_name {
                            FunctionName::Known(known) => {
                                m.text("known-function", known.variant_name().unwrap_or(""));
                            }
                            FunctionName::Qualified(name) => {
                                m.text("name", &name.debug_string());
                            }
                        }
                    }
                }
                if let Some(statement) = expr.ast_statement_id {
                    e.statement_id(&mut m, statement);
                }
                e.location(&mut m, expr.ast_node_id, "text");
                m.into_yaml()
            })
            .collect();
        out.insert("expressions", Yaml::Array(items));
    }

    // Parameters, scalar values and tables
    if !script.parameters.is_empty() {
        let items = script
            .parameters
            .iter()
            .map(|parameter| {
                let mut m = Map::new();
                m.text(
                    "kind",
                    match parameter.kind {
                        ParameterKind::Scalar => "scalar",
                        ParameterKind::Table => "table",
                    },
                );
                if let Some(name) = &parameter.name {
                    m.text("name", name);
                }
                if let Some(statement) = parameter.ast_statement_id {
                    e.statement_id(&mut m, statement);
                }
                if let Some(cast) = &parameter.cast_type {
                    m.text("cast", &cast.to_string());
                }
                e.location(&mut m, parameter.ast_node_id, "text");
                m.into_yaml()
            })
            .collect();
        out.insert("parameters", Yaml::Array(items));
    }

    // Name scopes, the FROM items and output columns that column refs resolve against
    if let Some(catalog) = scope_catalog {
        let items: Vec<Yaml> =
            script.name_scopes.iter().filter_map(|scope| encode_name_scope(&e, catalog, scope)).collect();
        if !items.is_empty() {
            out.insert("name-scopes", Yaml::Array(items));
        }
    }

    // Visualization specs
    if !script.visualization_specs.is_empty() {
        let items = script.visualization_specs.iter().map(|spec| encode_visualization(&e, spec)).collect();
        out.insert("visualizations", Yaml::Array(items));
    }

    // Parameter values
    if !script.param_values.is_empty() {
        let items = script
            .param_values
            .iter()
            .map(|input| {
                let mut m = Map::new();
                m.text("name", &input.name);
                if let Some(literal) = &input.literal {
                    m.text("value", &literal.to_hyper());
                }
                m.int("statement-id", input.statement_id as i64);
                m.into_yaml()
            })
            .collect();
        out.insert("param-values", Yaml::Array(items));
    }

    // Board placement
    if let Some(board) = &script.board {
        let mut m = Map::new();
        m.int("statement-id", board.statement_id as i64);
        m.0.extend(encode_dashboard_spec(&board.dashboard).0);
        out.insert("board", m.into_yaml());
    }

    // Card caption
    if let Some(caption) = &script.caption {
        let mut m = Map::new();
        m.int("statement-id", caption.statement_id as i64);
        m.text("title", &caption.title);
        if let Some(subtitle) = &caption.subtitle {
            m.text("subtitle", subtitle);
        }
        out.insert("caption", m.into_yaml());
    }

    // Flow position
    if let Some(flow) = &script.flow {
        let mut m = Map::new();
        m.int("statement-id", flow.statement_id as i64);
        if let Some((x, y)) = flow.position {
            m.int("x", x as i64);
            m.int("y", y as i64);
        }
        if let Some(width) = flow.width {
            m.int("width", width as i64);
        }
        if let Some(height) = flow.height {
            m.int("height", height as i64);
        }
        out.insert("flow", m.into_yaml());
    }

    // Runs only on request
    if script.manual {
        out.boolean("manual", true);
    }

    out.into_yaml()
}

/// `db.schema.origin:table.column` of a table column
fn column_catalog_id(e: &Encoder, catalog: &Catalog, loc: ColumnLoc) -> String {
    let table = if loc.table.entry == e.script.catalog_entry_id() {
        e.script.entry.table_declarations.get(loc.table.index as usize)
    } else {
        catalog.table(loc.table)
    };
    match table {
        Some(table) => format!("{}.{}", table_catalog_id(table.catalog_schema_id, table.table_id), loc.column),
        None => "?".into(),
    }
}

/// Encode a name scope, scopes without FROM items and output columns are skipped
fn encode_name_scope(e: &Encoder, catalog: &Catalog, scope: &NameScope) -> Option<Yaml> {
    if scope.sources.is_empty() && scope.output_columns.is_empty() {
        return None;
    }
    let mut m = Map::new();
    m.int("scope-id", scope.name_scope_id as i64);
    if let Some(parent) = scope.parent_scope {
        m.int("parent", parent as i64);
    }
    // The FROM items of the parent that the scope sees, its kind restricted by the clause of the parent around it
    let parent = scope.parent_scope.and_then(|p| e.script.scope(p));
    let visibility = parent.map_or(scope.parent_visibility, |p| p.child_visibility(&e.script.parsed.nodes, scope));
    if let Some(visibility) = visibility_name(visibility) {
        m.text("parent-sources", visibility);
    }
    if scope.column_correlation_barrier {
        m.insert("correlation-barrier", Yaml::Boolean(true));
    }
    if !scope.sources.is_empty() {
        let sources = scope
            .sources
            .iter()
            .map(|source| {
                let mut s = Map::new();
                match &source.table {
                    ReferencedTable::Table(_) => s.text("type", "table"),
                    ReferencedTable::Cte(_) => s.text("type", "cte"),
                    ReferencedTable::Subquery(_) => s.text("type", "subquery"),
                    ReferencedTable::Unresolved => s.text("type", "unresolved"),
                };
                if let Some(name) = &source.name {
                    s.text("name", name);
                }
                match &source.table {
                    ReferencedTable::Cte(loc) => {
                        let cte = e.script.name_scopes[loc.scope as usize].cte_definitions.at(loc.index as usize);
                        if let Some(child) = cte.and_then(|c| c.child_scope) {
                            s.int("scope", child as i64);
                        }
                    }
                    ReferencedTable::Subquery(child) => {
                        s.int("scope", *child as i64);
                    }
                    ReferencedTable::Table(_) | ReferencedTable::Unresolved => {}
                }
                if !source.column_aliases.is_empty() {
                    let aliases = source.column_aliases.iter().map(|a| string(&*a.text)).collect();
                    s.insert("column-aliases", Yaml::Array(aliases));
                }
                e.location(&mut s, source.ast_node_id, "text");
                s.into_yaml()
            })
            .collect();
        m.insert("sources", Yaml::Array(sources));
    }
    if !scope.joins.is_empty() {
        let joins = scope
            .joins
            .iter()
            .map(|join| {
                let mut j = Map::new();
                j.text("name", &join.name);
                let columns = join.columns.iter().map(|c| encode_scope_column(e, catalog, &c.column)).collect();
                j.insert("columns", Yaml::Array(columns));
                e.location(&mut j, join.ast_node_id, "text");
                j.into_yaml()
            })
            .collect();
        m.insert("joins", Yaml::Array(joins));
    }
    if !scope.clauses.is_empty() {
        let clauses = scope
            .clauses
            .iter()
            .map(|clause| {
                let mut c = Map::new();
                c.text("sources", visibility_name(clause.visibility).unwrap_or("all"));
                e.location(&mut c, clause.ast_node_id, "text");
                c.into_yaml()
            })
            .collect();
        m.insert("clauses", Yaml::Array(clauses));
    }
    if !scope.output_columns.is_empty() {
        let columns = scope.output_columns.iter().map(|column| encode_scope_column(e, catalog, column)).collect();
        m.insert("columns", Yaml::Array(columns));
    }
    e.location(&mut m, scope.ast_node_id, "text");
    Some(m.into_yaml())
}

/// The name of a restricted visibility of FROM items, None if all are visible
fn visibility_name(visibility: SourceVisibility) -> Option<&'static str> {
    match visibility {
        SourceVisibility::All => None,
        SourceVisibility::Before(_) => Some("before"),
        SourceVisibility::None => Some("none"),
        SourceVisibility::Only(_) => Some("only"),
        SourceVisibility::Except(_) => Some("except"),
        SourceVisibility::BeforeExcept(..) => Some("before-except"),
        SourceVisibility::Within(_) => Some("within"),
    }
}

/// Encode a column of a scope or of a join
fn encode_scope_column(e: &Encoder, catalog: &Catalog, column: &ScopeColumn) -> Yaml {
    let mut c = Map::new();
    let name = &column.column_name.text;
    c.text("name", if name.is_empty() { "?" } else { name });
    match column.source {
        ScopeColumnSource::Expression(expr) => {
            c.int("expression", expr as i64);
        }
        ScopeColumnSource::TableColumn(loc) => {
            c.text("table-column", &column_catalog_id(e, catalog, loc));
        }
        ScopeColumnSource::Computed { .. } => {
            c.insert("computed", Yaml::Boolean(true));
        }
    }
    c.into_yaml()
}

fn encode_visualization(e: &Encoder, spec: &VisualizationSpec) -> Yaml {
    let mut m = Map::new();
    m.int("statement-id", spec.statement_id as i64);
    e.location(&mut m, spec.ast_node_id, "source");
    m.text("renderer", spec.renderer.name());
    m.insert("dashboard", encode_dashboard_spec(&spec.dashboard).into_yaml());
    match &spec.renderer {
        VisRendererSpec::VegaLite { spec, highlight } => {
            m.insert("vegalite", string(serde_json::Value::Object(spec.clone()).to_string()));
            if let Some(highlight) = highlight {
                m.text("highlight", highlight);
            }
        }
        VisRendererSpec::Markdown(template) => {
            m.insert("markdown", string(template.clone()));
        }
        VisRendererSpec::Kpi(kpi) => {
            m.insert("kpi", encode_kpi_spec(&pack_kpi_spec(kpi)));
        }
        VisRendererSpec::Table => {}
    }
    m.into_yaml()
}

/// The capabilities of a case or of a connection, `capabilities: [vis, board]` offers only those, all without the key
pub fn capabilities_of(node: &Yaml) -> Capabilities {
    let Some(names) = node["capabilities"].as_vec() else { return Capabilities::ALL };
    let names = names.iter().map(|n| n.as_str().expect("a capability is a name"));
    Capabilities::only(names).unwrap_or_else(|e| panic!("{e}"))
}

/// Analyze a script against a catalog
pub fn analyze_script(catalog: &Catalog, input: &str) -> Result<AnalyzedScript, String> {
    let entry_id = catalog.allocate_entry_id();
    let parsed = Arc::new(parse(Arc::new(scan(input, 0, entry_id))));
    analyze(parsed, catalog).map_err(|e| e.message)
}

/// Analyze the script `catalog.script` of a case, add the analysis to it and return the catalog with its declarations
/// in the connection layer: as the script, or with `catalog.functions_complete: true` as a descriptor that declares
/// all functions of the engine (`CatalogDescriptor.functions_complete`), like the functions that the catalog loader
/// reads from a Hyper
pub fn complete_catalog(case: &mut Yaml) -> Result<Catalog, String> {
    let mut catalog = Catalog::new();
    catalog.set_capabilities(capabilities_of(case));
    let Some(node) = case.get_mut("catalog") else { return Ok(catalog) };
    let functions_complete = node.text("functions_complete") == "true";
    let Some(script) = node.get_mut("script") else { return Ok(catalog) };
    let analyzed = analyze_script(&catalog, &trim_input(&script.text("input")))?;
    script.extend(encode_catalog_script(&analyzed));
    if functions_complete {
        let mut descriptor = dashql_core::pack::pack_catalog_descriptor(&analyzed.entry).map_err(|e| e.message)?;
        descriptor.functions_complete = true;
        let entry_id = catalog.allocate_entry_id();
        catalog.replace_descriptor(entry_id, CatalogLayer::CONNECTION, descriptor).map_err(|e| e.message)?;
    } else {
        catalog.load_script(Arc::new(analyzed), CatalogLayer::CONNECTION).map_err(|e| e.message)?;
    }
    Ok(catalog)
}

/// Analyze the script of a case against its catalog
pub fn complete(case: &mut Yaml) -> Result<(), String> {
    let catalog = complete_catalog(case)?;
    let script = case.get_mut("script").ok_or("a case needs a script")?;
    let analyzed = analyze_script(&catalog, &trim_input(&script.text("input")))?;
    script.extend(encode_script(&analyzed, Some(&catalog)));
    Ok(())
}
