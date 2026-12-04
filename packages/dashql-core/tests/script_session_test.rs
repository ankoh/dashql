//! Tests of editor sessions: events, offset units, analysis projections, completion, diffs and
//! catalog publishing. Packed events go through `apply_buffer`.

use dashql_buffers::analyzer::ParameterKind;
use dashql_buffers::completion::CompletionT;
use dashql_buffers::cursor::RelativeSymbolPosition;
use dashql_buffers::diff::ScriptDiffOpCode;
use dashql_buffers::editor::{
    EditorAnalysisVersionT, EditorCursorSemanticKind, EditorDiagnosticSource, EditorEventAction, EditorEventIntent,
    EditorEventOrigin, EditorEventT, EditorOffsetUnit, EditorSelectionT, EditorSemanticReferenceKind,
    EditorSemanticResolution, EditorSemanticSpanT, EditorTextChangeT, EditorTextSpanT, EditorUpdateStatus,
    EditorUpdateT,
};
use dashql_buffers::execution::ScriptCompilationResultT;
use dashql_buffers::formatting::{FormattingConfigT, FormattingDialect, FormattingMode, KeywordCase};
use dashql_buffers::parser::{ScannerTokenType, StatementType};
use dashql_core::catalog::CatalogLayer;
use dashql_core::catalog::{Catalog, PROTO_NULL_U32};
use dashql_core::pack::pack_completion;
use dashql_core::script::Script;
use dashql_core::script_session::ScriptSession;
use dashql_core::vis_rewrite::VisBoard;
use std::cell::RefCell;
use std::rc::Rc;

/// The catalog shared by the sessions of a test
type CatalogHandle = Rc<RefCell<Catalog>>;

/// A session with its catalog, held like the wasm module holds them: the catalog is passed to every
/// call, and dropping the session removes its script from the catalog
struct Session {
    /// The catalog of the session
    catalog: CatalogHandle,
    /// The session
    inner: ScriptSession,
}

impl Session {
    fn apply(&mut self, event: &EditorEventT) -> EditorUpdateT {
        self.inner.apply(&self.catalog.borrow(), event)
    }

    fn apply_buffer(&mut self, event: &[u8]) -> EditorUpdateT {
        self.inner.apply_buffer(&self.catalog.borrow(), event)
    }

    fn analyze(&mut self) -> EditorUpdateT {
        self.inner.analyze(&self.catalog.borrow())
    }

    fn replace_text(&mut self, expected_text_version: u64, text: &str) -> EditorUpdateT {
        self.inner.replace_text(&self.catalog.borrow(), expected_text_version, text)
    }

    fn set_primary_cursor(&mut self, expected_text_version: u64, offset: u64) -> EditorUpdateT {
        self.inner.set_primary_cursor(&self.catalog.borrow(), expected_text_version, offset)
    }

    fn complete(&self, limit: usize, keyword_case: KeywordCase) -> dashql_core::error::Result<CompletionT> {
        self.inner.complete(&self.catalog.borrow(), limit, keyword_case)
    }

    fn compile_query(&mut self, config: &FormattingConfigT) -> ScriptCompilationResultT {
        self.inner.compile_query(&self.catalog.borrow(), config)
    }

    fn format(&mut self, config: &FormattingConfigT, parse_if_outdated: bool) -> dashql_core::error::Result<Script> {
        self.inner.format(&self.catalog.borrow(), config, parse_if_outdated)
    }

    fn load_into_catalog(&mut self, layer: CatalogLayer) -> dashql_core::error::Result<()> {
        self.inner.load_into_catalog(&mut self.catalog.borrow_mut(), layer)
    }

    fn drop_from_catalog(&mut self) {
        self.inner.drop_from_catalog(&mut self.catalog.borrow_mut());
    }
}

impl std::ops::Deref for Session {
    type Target = ScriptSession;

    fn deref(&self) -> &ScriptSession {
        &self.inner
    }
}

impl std::ops::DerefMut for Session {
    fn deref_mut(&mut self) -> &mut ScriptSession {
        &mut self.inner
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.inner.drop_from_catalog(&mut self.catalog.borrow_mut());
    }
}

const UTF8: EditorOffsetUnit = EditorOffsetUnit::UTF8_BYTES;
const UTF16: EditorOffsetUnit = EditorOffsetUnit::UTF16_CODE_UNITS;

/// The UTF-16 offset of the first occurrence of `needle`
fn utf16_offset(text: &str, needle: &str) -> u64 {
    text[..text.find(needle).unwrap()].encode_utf16().count() as u64
}

fn new_catalog() -> CatalogHandle {
    Rc::new(RefCell::new(Catalog::new()))
}

fn session(catalog: &CatalogHandle, unit: EditorOffsetUnit) -> Session {
    let inner = ScriptSession::new(&catalog.borrow(), unit).unwrap();
    Session { catalog: catalog.clone(), inner }
}

fn change(from: u64, to: u64, insert: &str) -> EditorTextChangeT {
    let mut change = EditorTextChangeT::default();
    change.from = from;
    change.to = to;
    change.insert = Some(insert.to_string());
    change
}

fn selection(anchor: u64, head: u64) -> Option<Box<EditorSelectionT>> {
    let mut selection = EditorSelectionT::default();
    selection.anchor = anchor;
    selection.head = head;
    Some(Box::new(selection))
}

fn event(expected_text_version: u64, changes: Vec<EditorTextChangeT>) -> EditorEventT {
    let mut event = EditorEventT::default();
    event.expected_text_version = expected_text_version;
    event.changes = Some(changes);
    event
}

/// Replace the text and analyze in one event
fn analyze(session: &mut Session, text: &str) -> EditorUpdateT {
    let mut e = event(session.text_version(), vec![change(0, session.text().len() as u64, text)]);
    e.analyze = true;
    session.apply(&e)
}

/// The text of a span, clamped to the end of the text (scanner errors at EOF end one byte past the
/// text)
fn read_span<'t>(text: &'t str, span: Option<&EditorTextSpanT>) -> &'t str {
    match span {
        Some(span) => {
            let begin = (span.offset as usize).min(text.len());
            let end = ((span.offset + span.length) as usize).min(text.len());
            &text[begin..end]
        }
        None => "",
    }
}

fn find_semantic_span<'u>(
    update: &'u EditorUpdateT,
    text: &str,
    kind: EditorSemanticReferenceKind,
    source: &str,
) -> Option<&'u EditorSemanticSpanT> {
    update.semantic_spans.iter().flatten().find(|s| s.kind == kind && read_span(text, Some(&s.text_span)) == source)
}

fn load_schema(catalog: &CatalogHandle, text: &str) -> Script {
    let mut catalog = catalog.borrow_mut();
    let mut schema = Script::new(&catalog);
    schema.replace_text(text);
    schema.analyze(&catalog, true).unwrap();
    catalog.load_script(schema.analyzed.clone().unwrap(), CatalogLayer::SESSION).unwrap();
    schema
}

fn config() -> FormattingConfigT {
    let mut config = FormattingConfigT::default();
    config.dialect = FormattingDialect::HYPER;
    config.mode = FormattingMode::INLINE;
    config.max_width = 80;
    config.indentation_width = 4;
    config
}

#[test]
fn applies_atomic_batch_in_pre_change_offsets() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert_eq!(session.replace_text(0, "abcdef").status, EditorUpdateStatus::OK);

    let mut e = event(1, vec![change(1, 2, "X"), change(4, 6, "YZ")]);
    e.origin = EditorEventOrigin::USER;
    e.intent = EditorEventIntent::EDIT;
    e.action = EditorEventAction::TYPE;
    e.primary_selection = selection(6, 6);

    let update = session.apply(&e);
    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert_eq!(session.text(), "aXcdYZ");
    assert_eq!(update.text_version, 2);
    assert_eq!(session.script().text_version(), 2);
    assert_eq!(update.state_revision, 2);
    assert_eq!(update.primary_selection.as_ref().unwrap().head, 6);
}

#[test]
fn preserves_input_order_for_insertions_at_same_offset() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert_eq!(session.replace_text(0, "ab").status, EditorUpdateStatus::OK);
    assert_eq!(session.apply(&event(1, vec![change(1, 1, "X"), change(1, 1, "Y")])).status, EditorUpdateStatus::OK);
    assert_eq!(session.text(), "aXYb");
}

#[test]
fn no_op_and_rejected_edits_preserve_text_version() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert_eq!(session.replace_text(0, "abc").status, EditorUpdateStatus::OK);
    let unchanged = session.replace_text(1, "abc");
    assert!(!unchanged.text_changed);
    assert_eq!(unchanged.text_version, 1);

    let mut e = event(1, vec![change(0, 1, "a"), change(100, 100, "")]);
    let update = session.apply(&e);
    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert!(!update.text_changed);
    assert_eq!(update.text_version, 1);
    assert_eq!(update.state_revision, 1);

    // Rust strings are valid UTF-8, an invalid insert can only arrive in a buffer, which fails
    // verification
    e.changes.as_mut().unwrap().push(change(2, 2, "\u{FFFF}"));
    let mut builder = flatbuffers::FlatBufferBuilder::new();
    let packed = e.pack(&mut builder);
    builder.finish(packed, None);
    let mut bytes = builder.finished_data().to_vec();
    let marker = "\u{FFFF}".as_bytes();
    let at = bytes.windows(marker.len()).position(|w| w == marker).unwrap();
    bytes[at] = 0xFF;
    let rejected = session.apply_buffer(&bytes);
    assert_eq!(rejected.status, EditorUpdateStatus::INVALID_EVENT);
    assert_eq!(session.text_version(), 1);
    assert_eq!(session.script().text_version(), 1);
    assert_eq!(session.text(), "abc");
}

#[test]
fn direct_script_edits_share_version_and_refresh_analysis() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert!(analyze(&mut session, "select 1").analysis_available);
    assert_eq!(session.set_primary_cursor(1, 7).status, EditorUpdateStatus::OK);
    let first_analysis = session.script().analyzed.clone().unwrap();
    session.script_mut().insert_text_at(0, "-- comment\n");
    assert_eq!(session.text_version(), 2);

    let stale = session.replace_text(1, "select 2");
    assert_eq!(stale.status, EditorUpdateStatus::STALE_TEXT_VERSION);
    assert_eq!(stale.text_version, 2);
    assert!(!stale.analysis_available);
    assert!(stale.syntax_spans.is_none());

    let update = session.analyze();
    assert_eq!(update.text_version, 2);
    assert!(update.analysis_updated);
    assert!(update.analysis_available);
    let analyzed = session.script().analyzed.clone().unwrap();
    assert!(!std::sync::Arc::ptr_eq(&analyzed, &first_analysis));
    assert_eq!(analyzed.parsed.scanned.text_version, 2);

    // A direct parse can invalidate snapshot identity without changing the text version
    session.script_mut().parse();
    let reparsed = session.analyze();
    assert!(reparsed.analysis_updated);
    assert!(reparsed.analysis_available);
    assert_eq!(reparsed.primary_cursor_state.as_ref().unwrap().text_offset, 7);
    assert_eq!(session.text_version(), 2);

    // Restoring an older snapshot must not fool the captured version of the session
    let script = session.script_mut();
    script.parsed = Some(first_analysis.parsed.clone());
    script.scanned = Some(first_analysis.parsed.scanned.clone());
    script.analyzed = Some(first_analysis);
    let restored = session.analyze();
    assert!(restored.analysis_updated);
    assert!(restored.analysis_available);
    assert_eq!(session.script().analyzed.as_ref().unwrap().parsed.scanned.text_version, 2);
    assert_eq!(session.text_version(), 2);
}

#[test]
fn clamps_insertion_past_document_end() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF16);
    assert_eq!(session.replace_text(0, "a\u{1F600}").status, EditorUpdateStatus::OK);
    assert_eq!(session.apply(&event(1, vec![change(100, 100, "!")])).status, EditorUpdateStatus::OK);
    assert_eq!(session.text(), "a\u{1F600}!");
}

#[test]
fn rejects_whole_overlapping_or_stale_batch() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert_eq!(session.replace_text(0, "abcdef").status, EditorUpdateStatus::OK);

    let overlap = session.apply(&event(1, vec![change(1, 4, "x"), change(3, 5, "y")]));
    assert_eq!(overlap.status, EditorUpdateStatus::OVERLAPPING_CHANGES);
    assert_eq!(session.text(), "abcdef");
    assert_eq!(session.text_version(), 1);
    assert_eq!(session.script().text_version(), 1);

    let stale = session.apply(&event(0, vec![change(0, 1, "z")]));
    assert_eq!(stale.status, EditorUpdateStatus::STALE_TEXT_VERSION);
    assert_eq!(session.text_version(), 1);
    assert_eq!(session.text(), "abcdef");
    assert_eq!(session.state_revision(), 1);
}

#[test]
fn converts_utf8_byte_offsets_and_rejects_split_codepoints() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert_eq!(session.replace_text(0, "a\u{e9}z").status, EditorUpdateStatus::OK);

    let valid = session.apply(&event(1, vec![change(1, 3, "\u{2603}")]));
    assert_eq!(valid.status, EditorUpdateStatus::OK);
    assert_eq!(session.text(), "a\u{2603}z");

    let split = session.apply(&event(2, vec![change(2, 3, "x")]));
    assert_eq!(split.status, EditorUpdateStatus::INVALID_RANGE);
    assert_eq!(session.text(), "a\u{2603}z");
    assert_eq!(session.text_version(), 2);
}

#[test]
fn uses_utf16_offsets_for_events_selections_and_projections() {
    let text = "select '\u{1F600}' from missing";
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF16);

    let update = analyze(&mut session, text);
    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert_eq!(update.offset_unit, UTF16);
    let missing = update
        .semantic_spans
        .iter()
        .flatten()
        .find(|s| s.kind == EditorSemanticReferenceKind::TABLE && s.resolution == EditorSemanticResolution::UNRESOLVED)
        .unwrap();
    assert_eq!(missing.text_span.offset, utf16_offset(text, "missing"));

    let mut e = event(1, vec![change(8, 10, "x")]);
    e.primary_selection = selection(9, 9);
    let update = session.apply(&e);
    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert_eq!(session.text(), "select 'x' from missing");
    assert_eq!(update.primary_selection.as_ref().unwrap().head, 9);

    let mut split_surrogate = event(2, vec![change(0, 0, "\u{1F600}")]);
    split_surrogate.primary_selection = selection(1, 1);
    assert_eq!(session.apply(&split_surrogate).status, EditorUpdateStatus::INVALID_RANGE);
}

#[test]
fn projects_completion_and_diff_as_utf16() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF16);
    let text = "-- \u{1F600}\ns";
    let end = utf16_offset(text, "s") + 1;
    assert_eq!(session.replace_text(0, text).status, EditorUpdateStatus::OK);
    assert_eq!(session.set_primary_cursor(1, end).status, EditorUpdateStatus::OK);
    assert_eq!(session.analyze().status, EditorUpdateStatus::OK);

    let completion = session.complete(10, KeywordCase::LOWER).unwrap();
    let candidates = completion.candidates.as_ref().unwrap();
    assert!(!candidates.is_empty());
    assert_eq!(completion.cursor_offset as u64, end);
    assert_eq!(candidates[0].target_location.as_ref().unwrap().offset as u64, utf16_offset(text, "s"));

    let mut target = Script::new(&catalog.borrow());
    let target_text = "-- \u{1F600}\nselect 2";
    target.replace_text(target_text);
    target.parse();
    let diff = session.diff(&target).unwrap();
    let ops = diff.ops.as_ref().unwrap();
    assert!(!ops.is_empty());
    assert_eq!(ops[0].target_span.as_ref().unwrap().offset as u64, utf16_offset(target_text, "select"));
}

#[test]
fn analyzes_at_catalog_revision() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert_eq!(
        session.replace_text(0, "create table items (id int); select * from items;").status,
        EditorUpdateStatus::OK
    );
    assert!(!catalog.borrow().contains(session.catalog_entry_id()));

    let update = session.analyze();
    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert!(update.analysis_updated);
    assert!(update.analysis_available);
    assert!(session.script().analyzed.is_some());
    assert!(!catalog.borrow().contains(session.catalog_entry_id()));
    assert_eq!(update.catalog_revision, catalog.borrow().version() as u64);
    assert_eq!(update.state_revision, 2);

    let no_op = session.analyze();
    assert!(!no_op.analysis_updated);
    assert_eq!(no_op.state_revision, 2);

    catalog.borrow_mut().clear();
    let catalog_refresh = session.analyze();
    assert!(catalog_refresh.analysis_updated);
    assert!(catalog_refresh.analysis_available);
    assert_eq!(catalog_refresh.catalog_revision, catalog.borrow().version() as u64);
    assert_eq!(catalog_refresh.state_revision, 3);

    let edit = session.replace_text(1, "select 1");
    assert_eq!(edit.status, EditorUpdateStatus::OK);
    assert!(!edit.analysis_available);
    assert!(session.script().analyzed.is_some());
}

#[test]
fn cursor_move_refreshes_analysis_after_catalog_revision() {
    let catalog = new_catalog();
    let mut source = session(&catalog, UTF16);
    let initial = analyze(&mut source, "select value from items");
    assert!(initial.analysis_available);
    assert!(initial.syntax_spans.is_some());

    let mut schema = session(&catalog, UTF16);
    assert!(analyze(&mut schema, "create table items (value int)").analysis_available);
    schema.load_into_catalog(CatalogLayer::SESSION).unwrap();

    let moved = source.set_primary_cursor(source.text_version(), 7);
    assert_eq!(moved.status, EditorUpdateStatus::OK);
    assert!(moved.analysis_available);
    assert!(moved.analysis_updated);
    assert!(moved.syntax_spans.is_some());
}

#[test]
fn editing_published_script_keeps_catalog_entry_until_republished() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert!(analyze(&mut session, "create table items (id int)").analysis_available);
    session.load_into_catalog(CatalogLayer::SESSION).unwrap();
    assert!(catalog.borrow().contains(session.catalog_entry_id()));

    let published_revision = catalog.borrow().version();
    let published_analysis = session.script().analyzed.clone().unwrap();
    assert_ne!(published_analysis.entry.catalog_version, published_revision);
    let no_op = session.replace_text(session.text_version(), "create table items (id int)");
    assert!(!no_op.text_changed);
    assert!(!no_op.analysis_available);
    assert!(catalog.borrow().contains(session.catalog_entry_id()));

    let refreshed = session.analyze();
    assert_eq!(refreshed.status, EditorUpdateStatus::OK);
    assert!(refreshed.analysis_updated);
    assert!(refreshed.analysis_available);
    let analyzed = session.script().analyzed.clone().unwrap();
    assert!(!std::sync::Arc::ptr_eq(&analyzed, &published_analysis));
    assert_eq!(analyzed.entry.catalog_version, published_revision);
    assert_eq!(refreshed.catalog_revision, published_revision as u64);
    assert_eq!(catalog.borrow().version(), published_revision);
    assert!(!session.analyze().analysis_updated);

    // An edit keeps the published version, the analysis ignores it
    let update = session.replace_text(session.text_version(), "create table updated (id int)");
    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert!(catalog.borrow().contains(session.catalog_entry_id()));
    assert_eq!(catalog.borrow().version(), published_revision);
    let edited = session.analyze();
    assert!(edited.analysis_available);
    let analyzed = session.script().analyzed.clone().unwrap();
    assert!(analyzed.errors.is_empty());
    // The snapshot of the analysis still holds the published version, the analysis reads its own
    let own = analyzed.snapshot.entry(session.catalog_entry_id()).unwrap();
    assert_eq!(&*own.data().table_declarations[0].table_name.table_name.text, "items");
    let loc = dashql_core::catalog::TableLoc { entry: session.catalog_entry_id(), index: 0 };
    assert_eq!(&*analyzed.table(loc).unwrap().table_name.table_name.text, "updated");

    // Publishing the new declarations bumps the version
    session.load_into_catalog(CatalogLayer::SESSION).unwrap();
    assert_eq!(catalog.borrow().version(), published_revision + 1);
}

#[test]
fn edit_can_synchronously_analyze_and_place_cursor() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    let mut e = event(0, vec![change(0, 0, "select 1")]);
    e.analyze = true;
    e.primary_selection = selection(8, 8);

    let update = session.apply(&e);
    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert!(update.analysis_updated);
    assert!(update.analysis_available);
    assert_eq!(session.script().cursor_offset(), Some(8));
    let state = update.primary_cursor_state.as_ref().unwrap();
    assert_eq!(state.text_offset, 8);
    assert_eq!(state.scanner_relative_position, RelativeSymbolPosition::END_OF_SYMBOL);
    assert!(!state.scanner_symbol_completable);
    assert_eq!(update.text_version, 1);
    assert_eq!(update.state_revision, 1);
}

#[test]
fn projects_the_tagged_comment_regions() {
    let text = "-- @param\n-- Two lines\n-- of text.\n-- @end\nselect 1;\n/* @vis table */\nselect 2";
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    let update = analyze(&mut session, text);

    let tags: Vec<_> = update
        .comment_tags
        .iter()
        .flatten()
        .map(|tag| {
            let lines: Vec<_> = tag.lines.iter().flatten().map(|line| read_span(text, Some(line))).collect();
            (tag.name.as_deref().unwrap_or(""), read_span(text, tag.text_span.as_ref()), lines)
        })
        .collect();
    assert_eq!(
        tags,
        vec![
            ("param", "-- @param\n-- Two lines\n-- of text.\n-- @end", vec!["Two lines", "of text."]),
            ("vis", "/* @vis table */", vec!["table"]),
        ]
    );
}

#[test]
fn projects_unicode_syntax_comments_and_diagnostics_as_utf8_bytes() {
    let text = "-- caf\u{e9}\nselect '\u{e9}' from missing";
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    let update = analyze(&mut session, text);

    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert!(update.analysis_available);
    let mut saw_comment = false;
    let mut saw_literal = false;
    for span in update.syntax_spans.iter().flatten() {
        if span.token_type == ScannerTokenType::COMMENT {
            assert_eq!(read_span(text, Some(&span.text_span)), "-- caf\u{e9}");
            assert_eq!(span.text_span.length, 8);
            saw_comment = true;
        }
        if span.token_type == ScannerTokenType::LITERAL_STRING {
            assert_eq!(read_span(text, Some(&span.text_span)), "'\u{e9}'");
            assert_eq!(span.text_span.length, 4);
            saw_literal = true;
        }
    }
    assert!(saw_comment);
    assert!(saw_literal);
    let missing = find_semantic_span(&update, text, EditorSemanticReferenceKind::TABLE, "missing").unwrap();
    assert_eq!(missing.resolution, EditorSemanticResolution::UNRESOLVED);
    assert_eq!(missing.text_span.offset, text.find("missing").unwrap() as u64);

    let mut scanner_session =
        Session { catalog: catalog.clone(), inner: ScriptSession::new(&catalog.borrow(), UTF8).unwrap() };
    let scanner_text = "select '\u{e9}";
    let scanner_update = analyze(&mut scanner_session, scanner_text);
    let diagnostics = scanner_update.diagnostics.as_ref().unwrap();
    let scanner = diagnostics.iter().find(|d| d.source == EditorDiagnosticSource::SCANNER).unwrap();
    assert_eq!(scanner.message.as_deref(), Some("unterminated quoted string"));
    assert_eq!(read_span(scanner_text, scanner.text_span.as_ref()), "'\u{e9}");

    let mut parser_session =
        Session { catalog: catalog.clone(), inner: ScriptSession::new(&catalog.borrow(), UTF8).unwrap() };
    let parser_text = "select 1 'alias'";
    let parser_update = analyze(&mut parser_session, parser_text);
    let parser =
        parser_update.diagnostics.iter().flatten().find(|d| d.source == EditorDiagnosticSource::PARSER).unwrap();
    assert!(!parser.message.as_deref().unwrap_or("").is_empty());
    assert!(!read_span(parser_text, parser.text_span.as_ref()).is_empty());
}

#[test]
fn projects_analyzer_errors_and_resolved_and_unresolved_references() {
    let catalog = new_catalog();
    let _schema = load_schema(&catalog, "create table items (id int); create table other (id int)");

    let mut ambiguous_session = session(&catalog, UTF8);
    let ambiguous_text = "select id from items, other";
    let ambiguous_update = analyze(&mut ambiguous_session, ambiguous_text);
    let analyzer =
        ambiguous_update.diagnostics.iter().flatten().find(|d| d.source == EditorDiagnosticSource::ANALYZER).unwrap();
    assert!(analyzer.message.as_deref().unwrap().contains("ambiguous"));
    assert_eq!(read_span(ambiguous_text, analyzer.text_span.as_ref()), "id");

    let mut session = session(&catalog, UTF8);
    let text = "select id, missing from items, absent";
    let update = analyze(&mut session, text);
    let items = find_semantic_span(&update, text, EditorSemanticReferenceKind::TABLE, "items").unwrap();
    let absent = find_semantic_span(&update, text, EditorSemanticReferenceKind::TABLE, "absent").unwrap();
    let id = find_semantic_span(&update, text, EditorSemanticReferenceKind::COLUMN, "id").unwrap();
    let missing = find_semantic_span(&update, text, EditorSemanticReferenceKind::COLUMN, "missing").unwrap();
    assert_eq!(items.resolution, EditorSemanticResolution::RESOLVED);
    assert_ne!(items.catalog_table_id, 0);
    assert_eq!(absent.resolution, EditorSemanticResolution::UNRESOLVED);
    assert_eq!(id.resolution, EditorSemanticResolution::RESOLVED);
    assert_eq!(id.catalog_table_id, items.catalog_table_id);
    assert_eq!(missing.resolution, EditorSemanticResolution::UNRESOLVED);
}

#[test]
fn projects_references_to_ctes_as_resolved() {
    let catalog = new_catalog();
    let _schema = load_schema(&catalog, "create table region (r_name text)");
    let mut session = session(&catalog, UTF8);
    let text = "with d as (select * from region) select * from d";
    let update = analyze(&mut session, text);
    let region = find_semantic_span(&update, text, EditorSemanticReferenceKind::TABLE, "region").unwrap();
    let d = find_semantic_span(&update, text, EditorSemanticReferenceKind::TABLE, "d").unwrap();
    assert_eq!(region.resolution, EditorSemanticResolution::RESOLVED);
    // A CTE has no catalog ids
    assert_eq!(d.resolution, EditorSemanticResolution::RESOLVED);
    assert_eq!(d.catalog_table_id, 0);
}

#[test]
fn projects_function_reference_spans() {
    let catalog = new_catalog();
    let _schema = load_schema(&catalog, "create table items (id int)");
    let mut session = session(&catalog, UTF8);
    let text = "select count(id) from items";
    let update = analyze(&mut session, text);
    assert!(find_semantic_span(&update, text, EditorSemanticReferenceKind::FUNCTION, "count").is_some());
    assert!(find_semantic_span(&update, text, EditorSemanticReferenceKind::TABLE, "items").is_some());
}

#[test]
fn projects_primary_cursor_semantic_context_and_related_references() {
    let catalog = new_catalog();
    let _schema = load_schema(&catalog, "create table items (id int)");
    let mut session = session(&catalog, UTF8);
    let text = "select id from items where id = 1 and items.id > 0";
    let update = analyze(&mut session, text);
    assert_eq!(update.status, EditorUpdateStatus::OK);

    let column_update = session.set_primary_cursor(session.text_version(), 8);
    let context = column_update.primary_cursor_context.as_ref().unwrap();
    assert_eq!(context.kind, EditorCursorSemanticKind::COLUMN_REFERENCE);
    assert!(context.resolved);
    assert_eq!(context.related_table_reference_ids.as_ref().unwrap().len(), 1);
    assert_eq!(context.related_column_reference_ids.as_ref().unwrap().len(), 3);
    assert_eq!(context.catalog_column_id, 0);

    let table_offset = text.find("items").unwrap() as u64 + 2;
    let table_update = session.set_primary_cursor(session.text_version(), table_offset);
    let context = table_update.primary_cursor_context.as_ref().unwrap();
    assert_eq!(context.kind, EditorCursorSemanticKind::TABLE_REFERENCE);
    assert!(context.resolved);
    assert_eq!(context.related_table_reference_ids.as_ref().unwrap().len(), 1);
    assert_eq!(context.related_column_reference_ids.as_ref().unwrap().len(), 3);
}

#[test]
fn a_cursor_after_an_alias_dot_is_a_column_reference_without_expression() {
    let catalog = new_catalog();
    let _schema = load_schema(&catalog, "create table items (id int)");
    let mut session = session(&catalog, UTF8);
    let text = "select i.* from items i";
    assert_eq!(analyze(&mut session, text).status, EditorUpdateStatus::OK);
    // `i.*` is no column ref, the cursor recovers the alias before the dot
    let update = session.set_primary_cursor(session.text_version(), text.find("i.*").unwrap() as u64 + 1);
    let context = update.primary_cursor_context.as_ref().unwrap();
    assert_eq!(context.kind, EditorCursorSemanticKind::COLUMN_REFERENCE);
    assert_eq!(context.reference_id, PROTO_NULL_U32);
    assert!(!context.resolved);
}

#[test]
fn projects_the_named_parameter_under_the_cursor() {
    let catalog = new_catalog();
    let _schema = load_schema(&catalog, "create table items (id int)");
    let mut session = session(&catalog, UTF8);
    let text = "select id from :orders where id > :min and id < $1";
    assert_eq!(analyze(&mut session, text).status, EditorUpdateStatus::OK);

    // A scalar parameter has no reference, the context carries only the parameter, also at its end
    let min = text.find(":min").unwrap() as u64;
    for offset in [min, min + 2, min + 4] {
        let update = session.set_primary_cursor(session.text_version(), offset);
        let context = update.primary_cursor_context.as_ref().unwrap();
        assert_eq!(context.kind, EditorCursorSemanticKind::NONE);
        let parameter = context.parameter.as_ref().unwrap();
        assert_eq!(parameter.name.as_deref(), Some("min"));
        assert_eq!(parameter.kind, ParameterKind::SCALAR);
        let span = parameter.text_span.as_ref().unwrap();
        assert_eq!((span.offset, span.length), (min, 4));
    }

    // A table parameter
    let orders = text.find(":orders").unwrap() as u64;
    let update = session.set_primary_cursor(session.text_version(), orders + 3);
    let parameter = update.primary_cursor_context.as_ref().unwrap().parameter.as_ref().unwrap();
    assert_eq!(parameter.name.as_deref(), Some("orders"));
    assert_eq!(parameter.kind, ParameterKind::TABLE);

    // Positional parameters and other tokens have none
    for offset in [text.find("$1").unwrap() as u64 + 1, 8] {
        let update = session.set_primary_cursor(session.text_version(), offset);
        assert!(update.primary_cursor_context.as_ref().is_none_or(|c| c.parameter.is_none()));
    }
}

/// The analysis version of an update
fn analysis_version(update: &EditorUpdateT) -> Option<Box<EditorAnalysisVersionT>> {
    let mut version = EditorAnalysisVersionT::default();
    version.text_version = update.text_version;
    version.catalog_revision = update.catalog_revision;
    Some(Box::new(version))
}

/// A cursor move of a host that holds an analysis
fn move_cursor(session: &mut Session, offset: u64, known: &EditorUpdateT) -> EditorUpdateT {
    let mut e = event(session.text_version(), vec![]);
    e.intent = EditorEventIntent::SELECTION;
    e.primary_selection = selection(offset, offset);
    e.known_analysis = analysis_version(known);
    session.apply(&e)
}

#[test]
fn omits_the_known_analysis() {
    let catalog = new_catalog();
    let _schema = load_schema(&catalog, "create table items (id int)");
    let mut session = session(&catalog, UTF8);
    let text = "select id from items where id = 1";
    let full = analyze(&mut session, text);
    assert!(full.analysis_available && !full.analysis_omitted);
    assert!(full.syntax_spans.is_some() && full.semantic_spans.is_some());

    // A cursor move sends the cursor only
    let moved = move_cursor(&mut session, 8, &full);
    assert_eq!(moved.status, EditorUpdateStatus::OK);
    assert!(moved.analysis_omitted && moved.selection_changed && moved.analysis_available);
    assert!(moved.diagnostics.is_none() && moved.syntax_spans.is_none() && moved.semantic_spans.is_none());
    assert!(moved.script_annotations.is_none() && moved.processing_statistics.is_none());
    assert_eq!(moved.primary_cursor_state.as_ref().unwrap().text_offset, 8);
    assert_eq!(moved.primary_cursor_context.as_ref().unwrap().kind, EditorCursorSemanticKind::COLUMN_REFERENCE);

    // A rejected event leaves it out too
    let mut stale = event(0, vec![]);
    stale.known_analysis = analysis_version(&full);
    let rejected = session.apply(&stale);
    assert_eq!(rejected.status, EditorUpdateStatus::STALE_TEXT_VERSION);
    assert!(rejected.analysis_omitted && rejected.syntax_spans.is_none());

    // A text change has a new analysis
    let mut typed = event(session.text_version(), vec![change(text.len() as u64, text.len() as u64, " ")]);
    typed.analyze = true;
    typed.known_analysis = analysis_version(&full);
    let typed = session.apply(&typed);
    assert!(typed.text_changed && !typed.analysis_omitted);
    assert!(typed.syntax_spans.is_some());

    // So does an analysis against a new catalog version
    let _other = load_schema(&catalog, "create table other (x int)");
    let reanalyzed = move_cursor(&mut session, 8, &typed);
    assert!(reanalyzed.analysis_updated && !reanalyzed.analysis_omitted);
    assert_ne!(reanalyzed.catalog_revision, typed.catalog_revision);
    assert!(reanalyzed.semantic_spans.is_some());
}

#[test]
fn projects_script_annotations_and_plain_processing_statistics() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    let text = "create table result (id int); select id from result";
    let update = analyze(&mut session, text);

    let annotations = update.script_annotations.as_ref().unwrap();
    let definitions = annotations.table_definitions.as_ref().unwrap();
    assert_eq!(definitions.len(), 1);
    assert_eq!(definitions[0].name.as_deref(), Some("result"));
    assert_eq!(definitions[0].statement_id, 0);
    assert_eq!(annotations.referenced_table_names.as_deref(), Some(&["result".to_string()][..]));
    assert!(!annotations.has_visualization_compilation);
    assert!(annotations.board_position.is_none());
    let statements = annotations.statements.as_ref().unwrap();
    assert_eq!(statements.len(), 2);
    assert_eq!(statements[0].statement_id, 0);
    assert_eq!(statements[0].statement_type, StatementType::CREATE_TABLE);
    assert_eq!(statements[1].statement_id, 1);
    assert_eq!(statements[1].statement_type, StatementType::SELECT);
    let statistics = update.processing_statistics.as_ref().unwrap();
    assert!(statistics.rope_bytes > 0);
    assert_eq!(statistics.scanner_input_bytes, text.len() as u64);
    assert!(statistics.scanner_symbol_bytes > 0);
    assert!(statistics.parser_ast_bytes > 0);
    assert!(statistics.analyzer_description_bytes > 0);
    assert!(statistics.scanner_last_elapsed_ns >= 0.0);
    assert!(statistics.parser_last_elapsed_ns >= 0.0);
    assert!(statistics.analyzer_last_elapsed_ns >= 0.0);
}

#[test]
fn projects_the_board_position_of_the_last_statement() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    // The placement of the last statement places the script, also without a renderer
    let update = analyze(
        &mut session,
        "/* @board width=2 */\nselect 1;\n/* @board row=1 column=3 width=4 height=2 */\ncreate table t (a int)",
    );
    let position = update.script_annotations.as_ref().unwrap().board_position.as_ref().unwrap();
    assert_eq!(
        (position.statement_id, position.row, position.column, position.width, position.height),
        (1, Some(1), Some(3), 4, 2)
    );
    let update = analyze(&mut session, "/* @board width=2 */\nselect 1;\nselect 2");
    assert!(update.script_annotations.as_ref().unwrap().board_position.is_none());
}

#[test]
fn projects_the_caption_of_the_last_statement() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    // The description of the last statement is the caption, its first line the title
    let update = analyze(
        &mut session,
        "/** Orders */\nselect 1;\n/**\n * Revenue\n * Last 28 days\n *\n * More.\n *\n * @vis table\n */\nselect 2",
    );
    let caption = update.script_annotations.as_ref().unwrap().caption.as_ref().unwrap();
    assert_eq!(
        (caption.statement_id, caption.title.as_deref(), caption.subtitle.as_deref()),
        (1, Some("Revenue"), Some("Last 28 days"))
    );
    let update = analyze(&mut session, "/** Orders */\nselect 1;\nselect 2");
    assert!(update.script_annotations.as_ref().unwrap().caption.is_none());
}

#[test]
fn projects_the_flow_position_of_the_script() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    let update =
        analyze(&mut session, "select 1;\n/* @vis table\n   @flow x=-16 y=240 width=400 height=96 */\nselect 2");
    let position = update.script_annotations.as_ref().unwrap().flow_position.as_ref().unwrap();
    assert_eq!(
        (position.statement_id, position.x, position.y, position.width, position.height),
        (1, Some(-16), Some(240), Some(400), Some(96))
    );
    // A box without a position is placed automatically
    let update = analyze(&mut session, "/* @flow width=200 */\nselect 1");
    let position = update.script_annotations.as_ref().unwrap().flow_position.as_ref().unwrap();
    assert_eq!(
        (position.statement_id, position.x, position.y, position.width, position.height),
        (0, None, None, Some(200), None)
    );
    let update = analyze(&mut session, "select 1");
    assert!(update.script_annotations.as_ref().unwrap().flow_position.is_none());
}

#[test]
fn sessions_rewrite_the_tags_of_their_script() {
    use dashql_core::annotation::AnnotationTag;
    use dashql_core::vis_rewrite::{VisFlow, VisRenderer};
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    analyze(&mut session, "select :min;\n-- @param Sales.\nselect 2");

    let mut annotation = session.script_mut().read_annotation(1, false).unwrap();
    assert_eq!(annotation.tags.len(), 1);
    annotation.tags.push(AnnotationTag::new("vis", vec!["table".to_string()]));
    assert_eq!(
        session.script_mut().rewrite_annotation(1, &annotation, false).unwrap(),
        "select :min;\n/**\n * @param Sales.\n * @vis table\n */\nselect 2"
    );
    assert_eq!(
        session.script_mut().rewrite_vis_renderer(1, Some(&VisRenderer::Table), false).unwrap(),
        "select :min;\n/**\n * @param Sales.\n * @vis table\n */\nselect 2"
    );
    assert_eq!(
        session
            .script_mut()
            .rewrite_vis_flow(Some(&VisFlow { position: Some((1, 2)), ..Default::default() }), false)
            .unwrap(),
        "select :min;\n/**\n * @param Sales.\n * @flow x=1 y=2\n */\nselect 2"
    );
    // The analysis puts the value at the first use of the input
    assert_eq!(
        session.script_mut().rewrite_param_tag("min", Some("3"), false).unwrap(),
        "/** @param :min = 3 */\nselect :min;\n-- @param Sales.\nselect 2"
    );
    // The rewrites return the text, the session keeps its own
    assert_eq!(session.text(), "select :min;\n-- @param Sales.\nselect 2");
    assert!(session.script_mut().read_annotation(2, false).is_err());
}

#[test]
fn sessions_take_allocated_entry_ids() {
    let catalog = new_catalog();
    let id = catalog.borrow().allocate_entry_id();
    let inner = ScriptSession::with_entry_id(&catalog.borrow(), UTF8, id).unwrap();
    assert_eq!(inner.catalog_entry_id(), id);
    let mut session = Session { catalog: catalog.clone(), inner };
    analyze(&mut session, "create table t (a int)");
    session.load_into_catalog(CatalogLayer::SESSION).unwrap();
    assert!(catalog.borrow().contains(id));
    // An id in the catalog collides, an id the catalog did not allocate is invalid
    assert!(ScriptSession::with_entry_id(&catalog.borrow(), UTF8, id).is_err());
    let unallocated = catalog.borrow().allocate_entry_id() + 1000;
    assert!(ScriptSession::with_entry_id(&catalog.borrow(), UTF8, unallocated).is_err());
}

#[test]
fn projects_statement_descriptions_as_utf16() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF16);
    let text = "-- \u{1F600} summary\nselect 1;";
    let update = analyze(&mut session, text);
    let statement = (utf16_offset(text, "select"), "select 1".len() as u64);

    let annotations = update.script_annotations.as_ref().unwrap();
    let statements = annotations.statements.as_ref().unwrap();
    assert_eq!(statements.len(), 1);
    let span = statements[0].text_span.as_ref().unwrap();
    assert_eq!((span.offset, span.length), statement);
    let descriptions = annotations.statement_descriptions.as_ref().unwrap();
    assert_eq!(descriptions.len(), 1);
    assert_eq!(descriptions[0].statement_id, 0);
    assert_eq!(descriptions[0].statement_type, StatementType::SELECT);
    let span = descriptions[0].text_span.as_ref().unwrap();
    assert_eq!((span.offset, span.length), statement);
}

#[test]
fn projects_incomplete_with_prefix_as_utf16() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF16);
    let update = analyze(&mut session, "wit");
    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert!(update.analysis_available);
}

#[test]
fn projects_incrementally_typed_with_prefix_as_utf16() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF16);
    for character in ["w", "i", "t"] {
        let offset = session.text().len() as u64;
        let mut e = event(session.text_version(), vec![change(offset, offset, character)]);
        e.analyze = true;
        e.primary_selection = selection(offset + 1, offset + 1);
        let update = session.apply(&e);
        assert_eq!(update.status, EditorUpdateStatus::OK);
        assert!(update.analysis_available);
    }
    assert_eq!(session.text(), "wit");
}

#[test]
fn projects_incomplete_with_prefix_after_utf8_as_utf16() {
    for text in ["\u{e9} wit", "'\u{e9}' wit", "-- \u{1F600}\nwit", "select '\u{e9}'; wit", "select caf\u{e9}\nwit"] {
        let catalog = new_catalog();
        let mut session = session(&catalog, UTF16);
        let update = analyze(&mut session, text);
        assert_eq!(update.status, EditorUpdateStatus::OK, "{text}");
        assert!(update.analysis_available, "{text}");
    }
}

#[test]
fn session_owns_script_and_update_buffers() {
    let catalog = new_catalog();
    let initial_catalog_revision = catalog.borrow().version();
    let entry_id;
    {
        let mut session = session(&catalog, UTF8);
        entry_id = session.catalog_entry_id();

        let update = session.replace_text(0, "select 42");
        assert_eq!(update.status, EditorUpdateStatus::OK);
        assert_eq!(update.offset_unit, UTF8);
        assert_eq!(update.text_version, 1);

        let mut builder = flatbuffers::FlatBufferBuilder::new();
        let packed = event(1, vec![change(9, 9, "!")]).pack(&mut builder);
        builder.finish(packed, None);
        let update = session.apply_buffer(builder.finished_data());
        assert_eq!(update.status, EditorUpdateStatus::OK);
        assert_eq!(update.text_version, 2);
        assert_eq!(session.text(), "select 42!");

        let update = session.set_primary_cursor(2, 10);
        assert_eq!(update.status, EditorUpdateStatus::OK);
        assert_eq!(update.primary_selection.as_ref().unwrap().head, 10);

        let update = session.analyze();
        assert_eq!(update.status, EditorUpdateStatus::OK);
        assert!(update.analysis_available);
        assert!(update.syntax_spans.as_ref().is_some_and(|s| !s.is_empty()));
        assert!(update.processing_statistics.as_ref().unwrap().scanner_input_bytes > 0);
        assert!(!catalog.borrow().contains(entry_id));

        assert_eq!(session.apply_buffer(&[]).status, EditorUpdateStatus::INVALID_EVENT);
    }
    assert!(!catalog.borrow().contains(entry_id));
    assert_eq!(catalog.borrow().version(), initial_catalog_revision);
}

#[test]
fn completion_api_matches_normal_script() {
    let text = "select caf\u{e9} from items";
    let cursor_offset = text.len();

    let script_catalog = Catalog::new();
    let mut script = Script::new(&script_catalog);
    script.replace_text(text);
    script.analyze(&script_catalog, true).unwrap();
    let cursor = script.move_cursor(&script_catalog, cursor_offset);
    let expected = pack_completion(&Script::complete_at_cursor(&cursor, 10).unwrap(), false);

    let session_catalog = new_catalog();
    let mut session = session(&session_catalog, UTF8);
    session.replace_text(0, text);
    session.set_primary_cursor(1, cursor_offset as u64);
    session.analyze();
    assert_eq!(session.complete(10, KeywordCase::LOWER).unwrap(), expected);
}

#[test]
fn compatibility_query_formatting_and_diff_apis() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    let source_text = "select 1 as value";
    session.replace_text(0, source_text);
    session.analyze();

    let compiled = session.compile_query(&config());
    assert_eq!(compiled.sql.as_deref(), Some(source_text));
    assert!(compiled.errors.as_ref().is_none_or(|e| e.is_empty()));

    assert!(session.script_mut().is_fully_formattable(&config(), true).unwrap());
    let formatted = session.format(&config(), true).unwrap();
    assert_eq!(formatted.to_text(), "select 1 as value;");

    let mut target = Script::new(&catalog.borrow());
    target.replace_text("select 2 as value");
    target.parse();
    let diff = session.diff(&target).unwrap();
    let ops = diff.ops.as_ref().unwrap();
    assert_eq!(ops.len(), 1);
    assert_eq!(ops[0].code, ScriptDiffOpCode::UPDATE);
}

#[test]
fn formats_long_comments_of_multi_byte_chars() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    // 100 chars of 3 bytes without a space wrap after 77 chars, the content width of 80, not inside a char
    session.replace_text(0, &format!("-- {}\nselect 1", "漢".repeat(100)));
    session.analyze();
    let mut config = config();
    config.mode = FormattingMode::PRETTY;
    let formatted = session.format(&config, true).unwrap();
    assert_eq!(formatted.to_text(), format!("-- {}\n-- {}\nselect 1;", "漢".repeat(77), "漢".repeat(23)));
}

#[test]
fn rewrites_the_board_placement_through_the_parsed_comments() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF16);
    let source =
        "/* \u{1F4CA} @vis board is text here\n   @vis table\n   @board row=1 width=4 */\nselect '\u{1F4CA}' as label";
    assert_eq!(session.replace_text(0, source).status, EditorUpdateStatus::OK);

    assert_eq!(
        session.script_mut().rewrite_vis_board(0, Some(&VisBoard { row: Some(2), column: Some(5), width: 6, height: 4 }), true).unwrap(),
        "/**\n * \u{1F4CA} @vis board is text here\n *\n * @vis table\n * @board row=2 column=5 width=6 height=4\n */\nselect '\u{1F4CA}' as label"
    );
    assert_eq!(
        session.script_mut().rewrite_vis_board(0, Some(&VisBoard { row: None, column: None, width: 6, height: 3 }), true).unwrap(),
        "/**\n * \u{1F4CA} @vis board is text here\n *\n * @vis table\n * @board width=6 height=3\n */\nselect '\u{1F4CA}' as label"
    );
}

#[test]
fn inserts_a_board_placement_into_a_visualization() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert_eq!(session.replace_text(0, "/* @vis table */\nselect 1").status, EditorUpdateStatus::OK);
    assert_eq!(
        session
            .script_mut()
            .rewrite_vis_board(0, Some(&VisBoard { row: Some(0), column: Some(0), width: 6, height: 3 }), true)
            .unwrap(),
        "/**\n * @vis table\n * @board row=0 column=0 width=6 height=3\n */\nselect 1"
    );
}

#[test]
fn catalog_load_and_drop_use_session_owned_script_and_layer() {
    let catalog = new_catalog();
    let entry_id;
    {
        let mut session = session(&catalog, UTF8);
        entry_id = session.catalog_entry_id();
        session.replace_text(0, "create table items (id int)");
        session.analyze();

        session.load_into_catalog(CatalogLayer::SESSION).unwrap();
        assert!(catalog.borrow().contains(entry_id));
        let entries: Vec<_> =
            catalog.borrow().entries_ranked().map(|(layer, e)| (e.data().catalog_entry_id, layer)).collect();
        assert_eq!(entries, vec![(entry_id, CatalogLayer::SESSION)]);

        session.drop_from_catalog();
        assert!(!catalog.borrow().contains(entry_id));

        session.load_into_catalog(CatalogLayer::SESSION).unwrap();
        assert!(catalog.borrow().contains(entry_id));
    }
    assert!(!catalog.borrow().contains(entry_id));
}

// Statement text, failed catalog analyses and 64-bit text versions

#[test]
fn get_statement_text_excludes_separator_and_trivia() {
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.insert_text_at(0, "  SELECT ';' AS value ; -- trailing comment\n");
    assert_eq!(script.statement_text(true).unwrap(), "SELECT ';' AS value");
}

#[test]
fn failed_catalog_analysis_does_not_block_script_sessions() {
    let catalog = new_catalog();
    let mut invalid = Script::new(&catalog.borrow());
    assert!(invalid.analyze(&catalog.borrow(), false).is_err());

    let mut session = session(&catalog, UTF16);
    assert_eq!(session.replace_text(0, "select 1").status, EditorUpdateStatus::OK);
    let analyzed = session.analyze();
    assert_eq!(analyzed.status, EditorUpdateStatus::OK);
    assert!(analyzed.analysis_available);
}

#[test]
fn session_exposes_64bit_text_versions() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    let version = (1u64 << 32) + 42;
    session.script_mut().set_text_version(version - 1);
    let update = session.replace_text(version - 1, "select 1");
    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert_eq!(update.text_version, version);
    assert_eq!(session.text_version(), version);

    let update = session.set_primary_cursor(version - 1, 0);
    assert_eq!(update.status, EditorUpdateStatus::STALE_TEXT_VERSION);
    assert_eq!(update.text_version, version);

    let update = session.apply_buffer(&[]);
    assert_eq!(update.status, EditorUpdateStatus::INVALID_EVENT);
    assert_eq!(update.text_version, version);
}

// Script facade methods

#[test]
fn reports_memory_statistics_of_the_latest_analysis() {
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    let text = "select a from b";
    script.replace_text(text);
    let memory = script.memory_statistics();
    assert_eq!(memory.rope_bytes as usize, text.len());
    assert_eq!(memory.latest_script.scanner_input_bytes, 0);
    script.analyze(&catalog, true).unwrap();
    let memory = script.memory_statistics();
    assert_eq!(memory.latest_script.scanner_input_bytes as usize, text.len());
    assert!(memory.latest_script.parser_ast_bytes > 0);
    assert_eq!(memory.latest_script.analyzer_name_index_size, 0);
    // The suffixes are sorted on the first search
    let _ = script.analyzed.as_ref().unwrap().name_search_index().search(b"a").count();
    assert!(script.memory_statistics().latest_script.analyzer_name_index_size > 0);
}

#[test]
fn places_queries_with_and_without_a_renderer() {
    let catalog = Catalog::new();
    let mut script = Script::new(&catalog);
    script.replace_text("select 1");
    let board = VisBoard { row: Some(-1), column: Some(20), width: 20, height: 0 };
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board), true).unwrap(),
        "/** @board column=0 width=12 height=1 */\nselect 1"
    );
    script.replace_text("/* @vis vegalite {\"mark\": \"bar\"} */\nselect 1");
    assert_eq!(
        script.rewrite_vis_board(0, Some(&board), true).unwrap(),
        "/**\n * @vis vegalite {\"mark\": \"bar\"}\n * @board column=0 width=12 height=1\n */\nselect 1"
    );
}

#[test]
fn rejects_unknown_offset_units() {
    let error = ScriptSession::new(&Catalog::new(), EditorOffsetUnit(99)).err().expect("invalid unit");
    assert_eq!(error.message, "invalid editor offset unit");
    assert_eq!(session(&new_catalog(), UTF8).offset_unit(), UTF8);
    assert_eq!(session(&new_catalog(), UTF16).offset_unit(), UTF16);
}

#[test]
fn rejects_reversed_change_ranges() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert_eq!(session.replace_text(0, "abcdef").status, EditorUpdateStatus::OK);
    let update = session.apply(&event(1, vec![change(4, 2, "X")]));
    assert_eq!(update.status, EditorUpdateStatus::INVALID_RANGE);
    assert_eq!(session.text(), "abcdef");
    assert_eq!(session.text_version(), 1);
}

#[test]
fn keeps_the_selection_while_it_resolves_in_the_new_text() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert_eq!(session.replace_text(0, "abcdef").status, EditorUpdateStatus::OK);
    assert!(session.primary_selection().is_none());

    let mut e = event(1, vec![]);
    e.primary_selection = selection(2, 4);
    let update = session.apply(&e);
    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert!(update.selection_changed);
    let kept = session.primary_selection().unwrap();
    assert_eq!((kept.anchor, kept.head), (2, 4));

    // An edit after the selection keeps it
    let update = session.apply(&event(1, vec![change(6, 6, "gh")]));
    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert!(!update.selection_changed);
    assert!(session.primary_selection().is_some());

    // An edit that removes the text the selection points into drops it
    let update = session.apply(&event(2, vec![change(2, 8, "")]));
    assert_eq!(update.status, EditorUpdateStatus::OK);
    assert!(update.selection_changed);
    assert!(session.primary_selection().is_none());
}

#[test]
fn rejects_selections_inside_of_code_points() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert_eq!(session.replace_text(0, "é").status, EditorUpdateStatus::OK);
    let mut e = event(1, vec![]);
    e.primary_selection = selection(1, 1);
    let update = session.apply(&e);
    assert_eq!(update.status, EditorUpdateStatus::INVALID_RANGE);
    assert!(session.primary_selection().is_none());
}

#[test]
fn diff_needs_parsed_scripts() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert_eq!(session.replace_text(0, "select 1").status, EditorUpdateStatus::OK);
    let mut target = Script::new(&catalog.borrow());
    target.replace_text("select 2");
    // Neither side is parsed yet
    let error = session.diff(&target).unwrap_err();
    assert_eq!(error.status, Some(dashql_buffers::status::StatusCode::SCRIPT_NOT_PARSED));
    session.script_mut().parse();
    assert!(session.diff(&target).is_err());
    target.parse();
    assert!(session.diff(&target).is_ok());
}

#[test]
fn diff_projects_spans_into_utf16() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF16);
    let text = "select '🙂'; select 1";
    assert_eq!(session.replace_text(0, text).status, EditorUpdateStatus::OK);
    session.script_mut().parse();
    let mut target = Script::new(&catalog.borrow());
    target.replace_text("select '🙂'; select 2");
    target.parse();
    let diff = session.diff(&target).unwrap();
    let ops = diff.ops.unwrap();
    assert!(!ops.is_empty());
    // The emoji takes 2 UTF-16 units but 4 UTF-8 bytes
    let utf16_length = text.encode_utf16().count() as u32;
    let spans: Vec<_> = ops.iter().filter_map(|op| op.source_span.as_ref()).collect();
    assert!(spans.iter().all(|s| s.offset + s.length <= utf16_length), "{spans:?}");
}

#[test]
fn republishing_equal_declarations_keeps_other_analyses_current() {
    let catalog = new_catalog();
    let mut schema = session(&catalog, UTF8);
    let mut query = session(&catalog, UTF8);
    assert!(analyze(&mut schema, "create table items (id int)").analysis_available);
    schema.load_into_catalog(CatalogLayer::SESSION).unwrap();
    assert!(analyze(&mut query, "select id from items").analysis_available);
    query.load_into_catalog(CatalogLayer::SESSION).unwrap();
    assert!(query.analyze().analysis_available);
    let revision = catalog.borrow().version();

    // Re-analyzing and republishing the schema changes nothing the query resolves against
    assert!(schema.analyze().analysis_available);
    schema.load_into_catalog(CatalogLayer::SESSION).unwrap();
    assert_eq!(catalog.borrow().version(), revision);
    let update = query.analyze();
    assert!(update.analysis_available);
    assert!(!update.analysis_updated);
}

#[test]
fn completion_ignores_published_version_of_edited_script() {
    let catalog = new_catalog();
    let mut session = session(&catalog, UTF8);
    assert!(analyze(&mut session, "create table items_old (id int)").analysis_available);
    session.load_into_catalog(CatalogLayer::SESSION).unwrap();

    let text = "create table items_new (id int); select * from items_";
    assert!(analyze(&mut session, text).analysis_available);
    assert_eq!(session.set_primary_cursor(session.text_version(), text.len() as u64).status, EditorUpdateStatus::OK);
    let completion = session.complete(10, KeywordCase::LOWER).unwrap();
    let texts: Vec<_> = completion.candidates.iter().flatten().filter_map(|c| c.completion_text.as_deref()).collect();
    assert!(texts.contains(&"items_new"), "{texts:?}");
    assert!(!texts.contains(&"items_old"), "{texts:?}");
}

#[test]
fn cursor_context_follows_a_declaration_that_moved_without_a_new_catalog_version() {
    let catalog = new_catalog();
    let mut schema = session(&catalog, UTF8);
    assert!(analyze(&mut schema, "create table t (x int)").analysis_available);
    schema.load_into_catalog(CatalogLayer::SESSION).unwrap();
    let mut query = session(&catalog, UTF8);
    let text = "select x from t";
    assert!(analyze(&mut query, text).analysis_available);

    // The declarations stay the same, only their locations move
    let schema_text = "-- items\ncreate table t (x int)";
    let revision = catalog.borrow().version();
    assert!(analyze(&mut schema, schema_text).analysis_available);
    schema.load_into_catalog(CatalogLayer::SESSION).unwrap();
    assert_eq!(catalog.borrow().version(), revision);

    let update = query.set_primary_cursor(query.text_version(), 7);
    let context = update.primary_cursor_context.as_ref().unwrap();
    let span = context.declaration_location.as_ref().expect("declaration location");
    assert_eq!(&schema_text[span.offset as usize..(span.offset + span.length) as usize], "x int");
}

#[test]
fn cursor_context_names_the_descriptor_that_declares_the_table() {
    // A descriptor has no script, so it names the entry without a location
    let catalog_sql = "create table items (\n    id integer,\n    name text\n);";
    let catalog = new_catalog();
    let descriptor_entry = {
        let mut catalog = catalog.borrow_mut();
        let mut catalog_script = Script::new(&catalog);
        catalog_script.replace_text(catalog_sql);
        catalog_script.analyze(&catalog, true).unwrap();
        let bytes =
            dashql_core::pack::pack_catalog_descriptor(&catalog_script.analyzed.as_ref().unwrap().entry).unwrap();
        let id = catalog_script.catalog_entry_id();
        catalog.replace_descriptor(id, CatalogLayer::CONNECTION, &bytes).unwrap();
        id
    };
    let check = |context: &dashql_buffers::editor::EditorCursorSemanticContextT| {
        assert_eq!(context.declaration_catalog_entry_id, descriptor_entry);
        assert!(context.declaration_location.is_none());
    };

    let mut session = session(&catalog, UTF8);
    let text = "select name from items";
    assert!(analyze(&mut session, text).analysis_available);
    check(session.set_primary_cursor(session.text_version(), 9).primary_cursor_context.as_ref().unwrap());
    check(
        session
            .set_primary_cursor(session.text_version(), text.find("items").unwrap() as u64 + 1)
            .primary_cursor_context
            .as_ref()
            .unwrap(),
    );
}

#[test]
fn table_parameters_resolve_columns_of_table_parameters() {
    use dashql_core::table_parameters::TableParameters;
    use std::sync::Arc;
    let catalog = Catalog::new();
    let mut foo = ScriptSession::new(&catalog, EditorOffsetUnit::UTF16_CODE_UNITS).unwrap();
    foo.replace_text(&catalog, 0, "select 1 as amount");
    foo.analyze(&catalog);
    let mut bar = ScriptSession::new(&catalog, EditorOffsetUnit::UTF16_CODE_UNITS).unwrap();
    bar.replace_text(&catalog, 0, "select f.amount from :foo f");
    bar.analyze(&catalog);
    let inputs = [("foo", foo.script().analyzed.as_deref()), ("bar", bar.script().analyzed.as_deref())];
    let results = Arc::new(TableParameters::derive(&inputs, &[], None));
    bar.set_table_parameters(Some(results.clone()));
    let update = bar.analyze(&catalog);
    assert!(update.analysis_updated, "{:?} {:?}", update.status, update.status_message);
}

#[test]
fn script_references_are_table_parameters_of_the_analysis() {
    let catalog = Catalog::new();
    let mut session = ScriptSession::new(&catalog, EditorOffsetUnit::UTF16_CODE_UNITS).unwrap();
    let text = "/* :foo */ select 'é :foo', * from :FOO f, :bar where 1 = :foo; insert into :foo values (1)";
    session.replace_text(&catalog, 0, text);
    session.analyze(&catalog);
    let names = vec!["foo".to_string(), "Bar".to_string()];
    let found: Vec<(u64, u64, Option<usize>)> =
        session.script_references(&names).into_iter().map(|(s, i)| (s.offset, s.length, i)).collect();
    // The UTF-16 offset of `:FOO` and `:bar` behind the `é` of the literal, not the comment, the literal, the scalar or the write target
    let utf16 = |needle: &str| text[..text.find(needle).unwrap()].encode_utf16().count() as u64;
    assert_eq!(found, [(utf16(":FOO"), 4, Some(0)), (utf16(":bar"), 4, Some(1))]);
    // A stale analysis finds nothing
    session.script_mut().insert_text_at(0, " ");
    assert!(session.script_references(&names).is_empty());
}

#[test]
fn the_cursor_relates_table_parameters_like_tables() {
    use dashql_core::table_parameters::TableParameters;
    use std::sync::Arc;
    let catalog = new_catalog();
    let _schema = load_schema(&catalog, "create table foo (a int)");
    let mut producer = session(&catalog, UTF8);
    analyze(&mut producer, "select 1 as a");
    let results =
        Arc::new(TableParameters::derive(&[("patient_fox", producer.script().analyzed.as_deref())], &[], None));
    let mut consumer = session(&catalog, UTF8);
    consumer.set_table_parameters(Some(results));
    let text = "select * from :patient_fox f, foo b where f.a = b.a";
    let update = analyze(&mut consumer, text);
    assert_eq!(update.status, EditorUpdateStatus::OK);
    // The parameter is a resolved table reference
    let span =
        find_semantic_span(&update, text, EditorSemanticReferenceKind::TABLE, ":patient_fox f").expect("table span");
    assert_eq!(span.resolution, EditorSemanticResolution::RESOLVED);
    let mut related = |offset: usize| {
        let update = consumer.set_primary_cursor(consumer.text_version(), offset as u64);
        let context = update.primary_cursor_context.as_ref().unwrap().clone();
        (
            context.kind,
            context.related_table_reference_ids.unwrap_or_default(),
            context.related_column_reference_ids.unwrap_or_default().len(),
        )
    };
    let table_ref = |source: &str| {
        find_semantic_span(&update, text, EditorSemanticReferenceKind::TABLE, source).unwrap().reference_id
    };
    // f of f.a relates :patient_fox f, b of b.a relates foo b
    let (kind, tables, columns) = related(text.find("f.a").unwrap());
    assert_eq!(kind, EditorCursorSemanticKind::COLUMN_REFERENCE);
    assert_eq!(tables, [table_ref(":patient_fox f")]);
    assert_eq!(columns, 1);
    let (_, tables, _) = related(text.find("b.a").unwrap());
    assert_eq!(tables, [table_ref("foo b")]);
    // The cursor on the parameter is on a table reference
    let (kind, tables, columns) = related(text.find("patient_fox").unwrap() + 2);
    assert_eq!(kind, EditorCursorSemanticKind::TABLE_REFERENCE);
    assert_eq!(tables, [table_ref(":patient_fox f")]);
    assert_eq!(columns, 1);
}

/// Does an opener typed at the `|` of a text, or over the range between two `|`, give a closer a partner?
fn opener_pairs(text: &str, opener: char, analyze_first: bool) -> bool {
    let catalog = new_catalog();
    let mut s = session(&catalog, UTF16);
    let marked: Vec<&str> = text.split('|').collect();
    let plain = marked.concat();
    if analyze_first {
        analyze(&mut s, &plain);
    } else {
        let version = s.text_version();
        assert_eq!(s.replace_text(version, &plain).status, EditorUpdateStatus::OK);
    }
    let from = marked[0].encode_utf16().count() as u64;
    let to = if marked.len() > 2 { from + marked[1].encode_utf16().count() as u64 } else { from };
    s.opener_pairs_unmatched_closer(from, to, opener)
}

#[test]
fn an_opener_pairs_an_unmatched_closer_of_its_statement() {
    for analyze_first in [false, true] {
        for (text, opener, pairs) in [
            ("|)", '(', true),
            ("|]", '[', true),
            ("|}", '{', true),
            ("select | value)", '(', true),
            ("select 'ä' | value)", '(', true),
            // The closer has a partner already, or is of another kind
            ("(()|)", '(', false),
            ("|]", '(', false),
            ("select |", '(', false),
            // Brackets in strings and comments are no symbols
            ("select | ')'", '(', false),
            ("select | -- )", '(', false),
            ("select | /* ) */", '(', false),
            ("select | /* outer /* nested */ ) */", '(', false),
            // Only the statement of the opener counts
            ("select | from t; select )", '(', false),
            ("select ); select | from t", '(', false),
            // The replaced text is left out
            ("select |(|1)", '(', true),
            ("select |x| 1", '(', false),
            // No opener
            ("|)", ')', false),
            ("|)", 'a', false),
        ] {
            assert_eq!(
                opener_pairs(text, opener, analyze_first),
                pairs,
                "{text:?} {opener:?} analyzed first: {analyze_first}"
            );
        }
    }
}

#[test]
fn an_opener_off_the_code_point_boundaries_pairs_nothing() {
    let catalog = new_catalog();
    let mut s = session(&catalog, UTF16);
    let version = s.text_version();
    s.replace_text(version, "😀)");
    assert!(!s.opener_pairs_unmatched_closer(1, 1, '('));
    assert!(s.opener_pairs_unmatched_closer(2, 2, '('));
    assert!(!s.opener_pairs_unmatched_closer(9, 9, '('));
}
