import * as dashql from '@akohn/dashql';

import { EditorState, StateEffect, StateField, Transaction } from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';

import { DashQLUpdateEffect } from './script_editor_state.js';
import { editorDiagnostics } from './dashql_script_references.js';

// The diagnostics that the editor shows: the underlines, the messages and tints of the lines, the gutter markers and the
// cursor tooltip. A statement that is being typed is incomplete most of the time and the parser reports that at the next
// token, often on the line below the cursor. So typing brings no new diagnostics, it only removes the ones it fixes. The
// errors of the script references are gone from an edit until they are checked again, the ones that showed return. The
// new ones show once the cursor moves without an edit or the editor loses the focus. The header of the card and the bar
// of the workbook count all of them meanwhile.

type EditorDiagnostic = dashql.buffers.editor.EditorDiagnosticT;

/// A diagnostic that showed when the user began to type
interface KnownDiagnostic {
    /// Where it starts in the text now, the edits since then moved it
    offset: number;
    severity: EditorDiagnostic['severity'];
    message: EditorDiagnostic['message'];
}

interface ShownDiagnosticsState {
    /// The diagnostics that showed when the user began to type, null unless the user edited the text since the cursor
    /// last moved on its own
    known: KnownDiagnostic[] | null;
    /// All diagnostics of the editor
    all: EditorDiagnostic[] | null;
    /// The shown ones, the array keeps its identity while they don't change
    shown: EditorDiagnostic[] | null;
}

/// The editor lost the focus, the user stopped typing
const StopTypingEffect = StateEffect.define<null>();

/// Is the user typing after a transaction?
function isTyping(typing: boolean, transaction: Transaction): boolean {
    if (transaction.effects.some(effect => effect.is(StopTypingEffect))) return false;
    // A text from the outside comes with an update, e.g. an accepted rewrite
    if (transaction.docChanged) return !transaction.effects.some(effect => effect.is(DashQLUpdateEffect));
    // Typing over a closing bracket only moves the cursor
    if (transaction.selection != null && !transaction.isUserEvent('input')) return false;
    return typing;
}

const ShownDiagnosticsField = StateField.define<ShownDiagnosticsState>({
    create: () => ({ known: null, all: null, shown: null }),
    update: (prev, transaction) => {
        const all = editorDiagnostics(transaction.state);
        if (!isTyping(prev.known != null, transaction)) {
            return prev.known == null && all === prev.all ? prev : { known: null, all, shown: all };
        }
        let known = prev.known ?? (prev.shown ?? []).flatMap(({ textSpan, severity, message }) =>
            textSpan == null ? [] : [{ offset: Number(textSpan.offset), severity, message }]);
        if (transaction.docChanged) {
            // The analysis may lag behind the text
            const { changes } = transaction;
            known = known.map(diagnostic => ({ ...diagnostic, offset: changes.mapPos(Math.min(diagnostic.offset, changes.length), 1) }));
        }
        if (all === prev.all) return known === prev.known ? prev : { known, all, shown: prev.shown };
        const shown = all?.filter(({ textSpan, severity, message }) => textSpan != null
            && known.some(k => k.offset === Number(textSpan.offset) && k.severity === severity && k.message === message)) ?? null;
        return { known, all, shown };
    },
});

/// The diagnostics that the editor shows, all of them without the plugin
export function shownDiagnostics(state: EditorState): EditorDiagnostic[] | null {
    const field = state.field(ShownDiagnosticsField, false);
    return field != null ? field.shown : editorDiagnostics(state);
}

/// Stops the typing when the editor loses the focus. Not a `focusChangeEffect`: an editor that unmounts with the focus
/// would still dispatch it after it was destroyed, to a script session that may be gone.
const StopTypingOnBlur = ViewPlugin.fromClass(class {
    private timer: ReturnType<typeof setTimeout> | undefined;
    constructor(private readonly view: EditorView) {}
    update(update: ViewUpdate) {
        if (!update.focusChanged || update.view.hasFocus || update.state.field(ShownDiagnosticsField).known == null) return;
        // A view can't dispatch during its update
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            if (!this.view.hasFocus) this.view.dispatch({ effects: StopTypingEffect.of(null) });
        }, 0);
    }
    destroy() {
        clearTimeout(this.timer);
    }
});

export const DashQLShownDiagnosticsPlugin = [ShownDiagnosticsField, StopTypingOnBlur];
