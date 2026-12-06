import * as dashql from '@akohn/dashql';

import { EditorView, Tooltip, showTooltip, tooltips } from '@codemirror/view';
import { Transaction, StateField } from '@codemirror/state';

import { DashQLProcessorPlugin } from './dashql_processor.js';
import { DashQLCompletionStatus } from './completion/dashql_completion_state.js';
import { shownDiagnostics } from './dashql_shown_diagnostics.js';

interface CursorError {
    severity: 'error' | 'warning';
    message: string;
    from: number;
    to: number;
}

function findErrorAtCursor(diagnostics: dashql.buffers.editor.EditorDiagnosticT[] | null, cursor: number): CursorError | null {
    for (const diagnostic of diagnostics ?? []) {
        const loc = diagnostic.textSpan;
        if (loc == null) continue;
        const from = Number(loc.offset);
        const to = Number(loc.offset + loc.length);
        if (from <= cursor && to >= cursor) {
            const severity = diagnostic.severity === dashql.buffers.editor.EditorDiagnosticSeverity.WARNING ? 'warning' : 'error';
            return { severity, message: typeof diagnostic.message === 'string' ? diagnostic.message : '', from, to };
        }
    }
    return null;
}

function createTooltip(error: CursorError): Tooltip {
    return {
        pos: error.from,
        end: error.to,
        arrow: true,
        create: (view: EditorView) => {
            const dom = document.createElement('div');
            dom.className = `cm-tooltip-cursor-diagnostics cm-tooltip-cursor-diagnostics-${error.severity}`;
            dom.textContent = error.message;
            // The tooltip shows over the page, an editor without the focus keeps its cursor but shows none
            dom.hidden = !view.hasFocus;
            return {
                dom,
                update: update => {
                    if (update.focusChanged) dom.hidden = !update.view.hasFocus;
                },
            };
        },
    };
}

interface CursorDiagnosticsSnapshot {
    update: dashql.buffers.editor.EditorDiagnosticT[] | null;
    pos: number;
    tooltip: Tooltip | null;
}

const CursorDiagnosticsField = StateField.define<CursorDiagnosticsSnapshot>({
    create: () => ({ update: null, pos: -1, tooltip: null }),
    update: (prev: CursorDiagnosticsSnapshot, transaction: Transaction) => {
        const pos = transaction.state.selection.main.head;
        const processor = transaction.state.field(DashQLProcessorPlugin);
        const update = shownDiagnostics(transaction.state);

        // Nothing changed?
        if (update === prev.update && pos === prev.pos) {
            return prev;
        }

        // Hide tooltip during active completion
        if (processor.scriptCompletion?.status == DashQLCompletionStatus.AVAILABLE) {
            return { update, pos, tooltip: null };
        }

        const error = findErrorAtCursor(update, pos);
        return { update, pos, tooltip: error ? createTooltip(error) : null };
    },
    provide: f => showTooltip.computeN([f], state => {
        const tooltip = state.field(f).tooltip;
        return tooltip ? [tooltip] : [];
    }),
});

export const DashQLCursorDiagnosticsPlugin = [
    CursorDiagnosticsField,
    // In the body like the completion list, the editor and its card would cut off a tooltip below their last line
    tooltips({ position: 'fixed', parent: document.body }),
    // CodeMirror adds a container with the theme of the editor to the body, without a box it covers nothing of the page.
    // The base theme of CodeMirror sets its display as important.
    EditorView.theme({ '&:not(.cm-editor)': { display: 'contents !important' } }),
];
