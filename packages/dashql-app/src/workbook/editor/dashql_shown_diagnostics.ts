import * as dashql from '@akohn/dashql';

import { EditorState, StateEffect, StateField, Transaction } from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';

import { DashQLUpdateEffect } from './dashql_processor.js';
import { editorDiagnostics } from './dashql_script_references.js';

// The diagnostics that the editor shows: the underlines, the messages and tints of the lines, the gutter markers and the
// cursor tooltip. A statement that is being typed is incomplete most of the time and the parser reports that at the next
// token, often on the line below the cursor. So typing brings no new diagnostics, it only removes the ones it fixes. The
// new ones show once the cursor moves without an edit or the editor loses the focus. The header of the card and the bar
// of the workbook count all of them meanwhile.

type EditorDiagnostic = dashql.buffers.editor.EditorDiagnosticT;

interface ShownDiagnosticsState {
    /// Did the user edit the text since the cursor last moved on its own?
    typing: boolean;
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
    create: () => ({ typing: false, all: null, shown: null }),
    update: (prev, transaction) => {
        const all = editorDiagnostics(transaction.state);
        const typing = isTyping(prev.typing, transaction);
        if (all === prev.all && typing === prev.typing) return prev;
        if (!typing || all == null) return { typing, all, shown: all };

        // Keep the diagnostics that were shown before the edit, at the places where the edit moved them
        const identify = (diagnostic: EditorDiagnostic, offset: number) => `${offset}:${diagnostic.severity}:${diagnostic.message}`;
        const known = new Set<string>();
        for (const diagnostic of prev.shown ?? []) {
            if (diagnostic.textSpan == null) continue;
            // The analysis may lag behind the text
            const offset = Math.min(Number(diagnostic.textSpan.offset), transaction.changes.length);
            known.add(identify(diagnostic, transaction.changes.mapPos(offset, 1)));
        }
        const shown = all.filter(diagnostic => diagnostic.textSpan != null && known.has(identify(diagnostic, Number(diagnostic.textSpan.offset))));
        return { typing, all, shown };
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
        if (!update.focusChanged || update.view.hasFocus || !update.state.field(ShownDiagnosticsField).typing) return;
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
