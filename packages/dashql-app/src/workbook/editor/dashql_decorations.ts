import * as dashql from '@akohn/dashql';
import { Decoration, DecorationSet, EditorView } from '@codemirror/view';
import { Transaction, StateField, RangeSetBuilder } from '@codemirror/state';

import { scriptEditorState } from './script_editor_state.js';
import { createScannerHighlightPlugin } from './dashql_decorations_standalone.js';
import { shownDiagnostics } from './dashql_shown_diagnostics.js';

import './dashql_decorations.css';

const CursorTableReference = Decoration.mark({
    class: 'dashql-tableref-cursor',
});
const FocusedTableReferenceDecoration = Decoration.mark({
    class: 'dashql-tableref-focus',
});
const ResolvedTableReferenceDecoration = Decoration.mark({
    class: 'dashql-tableref-resolved',
});
const UnresolvedTableReferenceDecoration = Decoration.mark({
    class: 'dashql-tableref-unresolved',
});
const CursorColumnReference = Decoration.mark({
    class: 'dashql-colref-cursor',
});
const FocusedColumnReferenceDecoration = Decoration.mark({
    class: 'dashql-colref-focus',
});
const ResolvedColumnReferenceDecoration = Decoration.mark({
    class: 'dashql-colref-resolved',
});
const UnresolvedColumnReferenceDecoration = Decoration.mark({
    class: 'dashql-colref-unresolved',
});
const FunctionReferenceDecoration = Decoration.mark({
    class: 'dashql-function-ref',
});
const ErrorDecoration = Decoration.mark({
    class: 'dashql-error',
});
const WarningDecoration = Decoration.mark({
    class: 'dashql-warning',
});

function buildDecorationsFromErrors(
    diagnostics: dashql.buffers.editor.EditorDiagnosticT[] | null,
): DecorationSet {
    const builder = new RangeSetBuilder<Decoration>();
    const decorations: DecorationInfo[] = [];
    for (const diagnostic of diagnostics ?? []) {
        const span = diagnostic.textSpan;
        if (span == null) continue;
        decorations.push({
            from: Number(span.offset),
            to: Number(span.offset + span.length),
            decoration: diagnostic.severity === dashql.buffers.editor.EditorDiagnosticSeverity.WARNING
                ? WarningDecoration
                : ErrorDecoration,
        });
    }

    decorations.sort((l: DecorationInfo, r: DecorationInfo) => {
        return l.from - r.from;
    });
    for (const deco of decorations) {
        builder.add(deco.from, deco.to, deco.decoration);
    }
    return builder.finish();
}

function buildDecorationsFromAnalysis(
    update: dashql.buffers.editor.EditorUpdateT | null | undefined,
): DecorationSet {
    const builder = new RangeSetBuilder<Decoration>();
    const decorations: DecorationInfo[] = [];
    for (const semantic of update?.semanticSpans ?? []) {
        const span = semantic.textSpan;
        if (span == null) continue;
        const resolved = semantic.resolution === dashql.buffers.editor.EditorSemanticResolution.RESOLVED;
        let decoration: Decoration;
        switch (semantic.kind) {
            case dashql.buffers.editor.EditorSemanticReferenceKind.TABLE:
                decoration = resolved ? ResolvedTableReferenceDecoration : UnresolvedTableReferenceDecoration;
                break;
            case dashql.buffers.editor.EditorSemanticReferenceKind.COLUMN:
                decoration = resolved ? ResolvedColumnReferenceDecoration : UnresolvedColumnReferenceDecoration;
                break;
            case dashql.buffers.editor.EditorSemanticReferenceKind.FUNCTION:
                decoration = FunctionReferenceDecoration;
                break;
        }
        decorations.push({
            from: Number(span.offset),
            to: Number(span.offset + span.length),
            decoration,
        });
    }
    decorations.sort((l: DecorationInfo, r: DecorationInfo) => {
        return l.from - r.from;
    });
    for (const deco of decorations) {
        builder.add(deco.from, deco.to, deco.decoration);
    }
    return builder.finish();
}

/// The decorations of the references related to the one under the cursor, the one under the cursor stands out
function buildDecorationsFromFocus(
    update: dashql.buffers.editor.EditorUpdateT | null | undefined,
    focus: dashql.buffers.editor.EditorCursorSemanticContextT | null,
): DecorationSet {
    const builder = new RangeSetBuilder<Decoration>();
    if (focus == null) return builder.finish();
    const decorations: DecorationInfo[] = [];
    const spans = update?.semanticSpans ?? [];
    const ReferenceKind = dashql.buffers.editor.EditorSemanticReferenceKind;
    const add = (kind: dashql.buffers.editor.EditorSemanticReferenceKind, referenceId: number, decoration: Decoration) => {
        // XXX invalidate focused refs at write front
        const ts = spans.find(span => span.kind === kind && span.referenceId === referenceId)?.textSpan;
        if (ts == null) return;
        decorations.push({ from: Number(ts.offset), to: Number(ts.offset + ts.length), decoration });
    };
    const isTable = focus.kind === dashql.buffers.editor.EditorCursorSemanticKind.TABLE_REFERENCE;
    for (const referenceId of focus.relatedColumnReferenceIds) {
        const underCursor = !isTable && referenceId === focus.referenceId;
        add(ReferenceKind.COLUMN, referenceId, underCursor ? CursorColumnReference : FocusedColumnReferenceDecoration);
    }
    for (const referenceId of focus.relatedTableReferenceIds) {
        const underCursor = isTable && referenceId === focus.referenceId;
        add(ReferenceKind.TABLE, referenceId, underCursor ? CursorTableReference : FocusedTableReferenceDecoration);
    }
    decorations.sort((l: DecorationInfo, r: DecorationInfo) => {
        return l.from - r.from;
    });
    for (const deco of decorations) {
        builder.add(deco.from, deco.to, deco.decoration);
    }
    return builder.finish();
}


interface DecorationInfo {
    from: number;
    to: number;
    decoration: Decoration;
}


interface ScriptDecorationState {
    decorations: DecorationSet;
    /// The spans the decorations were built from, an update that omits an unchanged analysis keeps them
    spans: unknown[] | null;
}

/// Syntax highlighting derived from the portable editor projection.
/// Viewport-limited: decorates only the visible spans.
const ScannerHighlightPlugin = createScannerHighlightPlugin(
    view => view.state.field(scriptEditorState).editorUpdate ?? null,
);

/// Decorations for scanner, parser or analyzer errors in the DashQL script
const ErrorDecorationField: StateField<ScriptDecorationState> = StateField.define<ScriptDecorationState>({
    create: () => {
        const config: ScriptDecorationState = {
            decorations: new RangeSetBuilder<Decoration>().finish(),
            spans: null,
        };
        return config;
    },
    update: (state: ScriptDecorationState, transaction: Transaction) => {
        // Spans untouched?
        const spans = shownDiagnostics(transaction.state);
        if (spans === state.spans) {
            return state;
        }
        // Rebuild decorations
        const s = { ...state };
        s.spans = spans;
        s.decorations = buildDecorationsFromErrors(spans);
        return s;
    },
});

const AnalyzerDecorationsField: StateField<ScriptDecorationState> = StateField.define<ScriptDecorationState>({
    create: () => {
        const config: ScriptDecorationState = {
            decorations: new RangeSetBuilder<Decoration>().finish(),
            spans: null,
        };
        return config;
    },
    update: (state: ScriptDecorationState, transaction: Transaction) => {
        // Spans untouched?
        const editorState = transaction.state.field(scriptEditorState);
        const spans = editorState.editorUpdate?.semanticSpans ?? null;
        if (spans === state.spans) {
            return state;
        }
        // Rebuild decorations
        const s = { ...state };
        s.spans = spans;
        s.decorations = buildDecorationsFromAnalysis(editorState.editorUpdate);
        return s;
    },
});

interface FocusDecorationState {
    decorations: DecorationSet;
    /// The semantic spans the decorations were built from
    semanticSpans: dashql.buffers.editor.EditorSemanticSpanT[] | null;
    /// The focus the decorations were built from
    focus: dashql.buffers.editor.EditorCursorSemanticContextT | null;
}

/// Decorations derived from the user focus
const FocusDecorationField: StateField<FocusDecorationState> = StateField.define<FocusDecorationState>({
    // Create the initial state
    create: () => {
        const config: FocusDecorationState = {
            decorations: new RangeSetBuilder<Decoration>().finish(),
            semanticSpans: null,
            focus: null,
        };
        return config;
    },
    // Mirror the DashQL state
    update: (state: FocusDecorationState, transaction: Transaction) => {
        // Scanned program untouched?
        const editorState = transaction.state.field(scriptEditorState);
        const semanticSpans = editorState.editorUpdate?.semanticSpans ?? null;
        if (semanticSpans === state.semanticSpans && editorState.focus === state.focus) {
            return state;
        }
        // Rebuild decorations from the portable UTF-16 projection.
        return {
            semanticSpans,
            focus: editorState.focus,
            decorations: buildDecorationsFromFocus(editorState.editorUpdate, editorState.focus),
        };
    },
});

const ErrorDecorations = EditorView.decorations.from(ErrorDecorationField, state => state.decorations);
const AnalyzerDecorations = EditorView.decorations.from(AnalyzerDecorationsField, state => state.decorations);
const FocusDecorations = EditorView.decorations.from(FocusDecorationField, state => state.decorations);

/// Bundle the decoration extensions
export const DashQLDecorationPlugin = [ScannerHighlightPlugin, ErrorDecorationField, ErrorDecorations, AnalyzerDecorationsField, AnalyzerDecorations, FocusDecorationField, FocusDecorations];
