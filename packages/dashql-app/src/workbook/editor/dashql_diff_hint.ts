import { Prec } from '@codemirror/state';
import { EditorView, keymap, KeyBinding } from '@codemirror/view';

import { DashQLProcessorPlugin } from './dashql_processor.js';

/// Accept or reject the pending diff through the owner of the script. False without a diff or an owner that resolves
/// it, the key falls through then.
function resolvePendingDiff(view: EditorView, accept: boolean): boolean {
    const processor = view.state.field(DashQLProcessorPlugin);
    if (processor.scriptPendingDiff == null || processor.resolveDiff == null) {
        return false;
    }
    processor.resolveDiff(accept);
    return true;
}

/// Enter accepts, Escape rejects. Both no-op (return false, letting the key fall through) when no
/// diff is pending, and defer to an active completion via lower precedence than the completion
/// keymap (which is registered at Prec.highest).
///
/// The Accept/Reject *buttons* live in the card body, not in a panel inside the editor. This keymap
/// keeps the Enter/Escape shortcuts working while the diff editor holds focus.
const KEYBINDINGS: KeyBinding[] = [
    { key: 'Enter', run: view => resolvePendingDiff(view, true) },
    { key: 'Escape', run: view => resolvePendingDiff(view, false) },
];

export const DashQLDiffHintPlugin = [
    Prec.high(keymap.of(KEYBINDINGS)),
];
