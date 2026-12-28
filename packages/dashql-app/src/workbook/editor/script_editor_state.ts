import * as dashql from '@akohn/dashql';

import type { EditorView } from '@codemirror/view';
import { EditorState, SelectionRange, StateField, StateEffect, StateEffectType, Transaction } from '@codemirror/state';

import { completeAtCursor, updateCompletion, type CompletedScript } from './completion/dashql_completion_update.js';
import type { ScriptEditorChange } from './completion/dashql_completion_state.js';

const LOG_PREFIX = '[workbook-editor-debug]';

/// A click on a named parameter in an editor
export interface DashQLParameterClick {
    /// The name of the parameter without the prefix and the quotes
    name: string;
    /// Is the parameter a table, a reference to a script or an attachment? Otherwise it is a scalar value, an input of
    /// the workbook.
    table: boolean;
    /// The span of the parameter with its prefix in the document
    from: number;
    to: number;
}

/// A state that is handed to the editor from the outside
export type ScriptEditorUpdate = ScriptEditorChange & {
    keywordCase?: dashql.buffers.formatting.KeywordCase;
    /// Is the script of the editor the selected script of its workbook? The editor derives the semantic focus of its
    /// cursor and its completion while the user works in it. An update from the outside derives it again for the
    /// selected script and clears it for the others. Editors outside of a workbook leave it unset.
    selected?: boolean;

    /// The text version of the session that the document shows after this update, e.g. after the editor took the text
    /// of the session. The events of the editor name it, an event of a document that missed a change of the session is
    /// stale. Left out, the editor keeps the version it knows.
    textVersion?: bigint;
    /// Apply an event through the owner of the session, e.g. the runtime for the script of a workbook, with the update
    /// that the editor holds. Null if the owner holds another session. Without, the editor applies the event to the
    /// session itself.
    applyEvent?: (event: dashql.buffers.editor.EditorEventT, known: dashql.buffers.editor.EditorUpdateT | null) => dashql.buffers.editor.EditorUpdateT | null;
    /// The session changed without the editor, an event of the editor was stale: the document has to show the text of
    /// the session again. Called during the update of the editor, the callee dispatches later.
    onStaleText?: () => void;

    /// A click on a named parameter of the script, `:min` or `from :orders`, see `DashQLParameterClickPlugin`
    onParameterClick?: (click: DashQLParameterClick, view: EditorView) => void;
    /// Accept or reject the staged rewrite of `scriptPendingDiff` through the owner of the script, e.g. the runtime for
    /// the script of a workbook. The owner clears the diff with its next update, a genuine edit of the user accepts it
    /// there as well. Without, Enter and Escape don't resolve a diff.
    resolveDiff?: (accept: boolean) => void;

    /// This callback is called when the editor updates the script, the cursor, completions.
    onUpdate: (out: ScriptEditorChange) => void;
}
/// The state of a script editor
export type ScriptEditorState = ScriptEditorUpdate & {
    /// The reference under the cursor whose related references the editor highlights, see `selected`. Null without
    /// one and while the editor completes.
    focus: dashql.buffers.editor.EditorCursorSemanticContextT | null;
};

/// The reference under the cursor of an update, null without one
function cursorFocus(update: dashql.buffers.editor.EditorUpdateT | null | undefined): dashql.buffers.editor.EditorCursorSemanticContextT | null {
    const context = update?.primaryCursorContext;
    return context == null || context.kind === dashql.buffers.editor.EditorCursorSemanticKind.NONE ? null : context;
}

/// The focus of an editor: none while it completes, otherwise the reference under its cursor
function deriveFocus(state: ScriptEditorState): dashql.buffers.editor.EditorCursorSemanticContextT | null {
    return state.scriptCompletion != null ? null : cursorFocus(state.editorUpdate);
}

function editorUpdateMessage(update: dashql.buffers.editor.EditorUpdateT): string {
    return typeof update.statusMessage === 'string' && update.statusMessage.length > 0
        ? update.statusMessage
        : `editor update failed with status ${update.status}`;
}

function eventAction(transaction: Transaction): dashql.buffers.editor.EditorEventAction {
    const userEvent = transaction.annotation(Transaction.userEvent);
    if (userEvent?.startsWith('input.type')) return dashql.buffers.editor.EditorEventAction.TYPE;
    if (userEvent?.startsWith('input.paste')) return dashql.buffers.editor.EditorEventAction.PASTE;
    if (userEvent?.startsWith('delete.')) return dashql.buffers.editor.EditorEventAction.DELETE;
    if (userEvent === 'undo') return dashql.buffers.editor.EditorEventAction.UNDO;
    if (userEvent === 'redo') return dashql.buffers.editor.EditorEventAction.REDO;
    return dashql.buffers.editor.EditorEventAction.APPLY;
}

/// Build one portable event from CodeMirror's pre-change ranges and post-change selection.
export function transactionToEditorEvent(
    transaction: Transaction,
    expectedTextVersion: bigint,
): dashql.buffers.editor.EditorEventT {
    const changes: dashql.buffers.editor.EditorTextChangeT[] = [];
    transaction.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        changes.push(new dashql.buffers.editor.EditorTextChangeT(
            BigInt(fromA),
            BigInt(toA),
            inserted.sliceString(0),
        ));
    });
    const selection = transaction.newSelection.main;
    const userEvent = transaction.annotation(Transaction.userEvent);
    return new dashql.buffers.editor.EditorEventT(
        expectedTextVersion,
        changes,
        new dashql.buffers.editor.EditorSelectionT(
            BigInt(selection.anchor),
            BigInt(selection.head),
        ),
        userEvent == null
            ? dashql.buffers.editor.EditorEventOrigin.SYSTEM
            : dashql.buffers.editor.EditorEventOrigin.USER,
        transaction.docChanged
            ? dashql.buffers.editor.EditorEventIntent.EDIT
            : dashql.buffers.editor.EditorEventIntent.SELECTION,
        eventAction(transaction),
        transaction.docChanged,
    );
}

/// Effect to update the state attached to a CodeMirror editor
export const DashQLUpdateEffect: StateEffectType<ScriptEditorUpdate> = StateEffect.define<ScriptEditorUpdate>();

/// Does the update of the core miss the selection of the editor? The core projects a cursor state only for a collapsed
/// selection, a selected range has none.
function lacksSelection(update: dashql.buffers.editor.EditorUpdateT | null | undefined, selection: SelectionRange): boolean {
    if (update == null) return true;
    if (selection.empty) return update.primaryCursorState == null;
    const known = update.primarySelection;
    return known == null || Number(known.anchor) !== selection.anchor || Number(known.head) !== selection.head;
}

/// What the completion reads of the script after a transaction
function completedScript(state: ScriptEditorState, prevState: ScriptEditorState, session: CompletedScript['session']): CompletedScript {
    return {
        session,
        keywordCase: state.keywordCase,
        cursor: state.editorUpdate?.primaryCursorState ?? null,
        previousCursor: prevState.editorUpdate?.primaryCursorState ?? null,
    };
}

/// The script of an editor with its completion
export const scriptEditorState: StateField<ScriptEditorState> = StateField.define<ScriptEditorState>({
    // Create the initial state
    create: () => {
        // By default, the DashQL script is not configured
        const config: ScriptEditorState = {
            scriptKey: 0,
            scriptSession: null,
            editorUpdate: null,
            scriptCompletion: null,
            scriptPendingDiff: null,

            focus: null,
            keywordCase: dashql.buffers.formatting.KeywordCase.LOWER,
            onParameterClick: undefined,

            onUpdate: () => { },
        };
        return config;
    },
    // Mirror the DashQL state
    update: (prevState: ScriptEditorState, transaction: Transaction) => {
        let state: ScriptEditorState = prevState;

        // Did the selection change?
        const prevSelection = transaction.startState.selection.asSingle();
        const newSelection = transaction.newSelection.asSingle();
        const selectionChanged = !prevSelection.eq(newSelection);
        const selection: number | null = newSelection.main.to;

        // Did the user provide us with a new DashQL script?
        let externalUpdate = false;
        for (const effect of transaction.effects) {
            // DashQL update effect?
            if (effect.is(DashQLUpdateEffect)) {
                const keepLocalCompletion = state.scriptSession === effect.value.scriptSession
                    && state.editorUpdate?.stateRevision === effect.value.editorUpdate?.stateRevision;
                const sameSession = state.scriptSession === effect.value.scriptSession;
                state = {
                    ...state,
                    ...effect.value,
                    // The document shows this version of the text, or the one it showed of the same session
                    textVersion: effect.value.textVersion ?? (sameSession ? state.textVersion : undefined),
                    keywordCase: effect.value.keywordCase ?? dashql.buffers.formatting.KeywordCase.LOWER,
                    // Completion is editor-owned interaction state. An asynchronous workbook
                    // round-trip must not resurrect a completion that was locally dismissed.
                    scriptCompletion: keepLocalCompletion
                        ? state.scriptCompletion
                        : effect.value.scriptCompletion,
                    // The focus is the editor's own as well
                    focus: state.focus,
                };
                // Another script was selected
                if (state.selected === false) {
                    state.focus = null;
                }

                // Script changed?
                // Signaled either through a completely new script or through a new script buffer, or a document that
                // takes the text of the session with this transaction. The session holds that text already.
                if (
                    prevState.scriptSession !== state.scriptSession ||
                    prevState.editorUpdate?.stateRevision !== state.editorUpdate?.stateRevision ||
                    (effect.value.textVersion != null && transaction.docChanged)
                ) {
                    if (state.selected !== false) {
                        state.focus = deriveFocus(state);
                    }
                    return state;
                }

                // Is a redundant update?
                const redundantUpdate = prevState.scriptSession == effect.value.scriptSession
                    && prevState.editorUpdate?.stateRevision == effect.value.editorUpdate?.stateRevision
                    && prevState.scriptPendingDiff == effect.value.scriptPendingDiff
                    && prevState.focus == state.focus
                    && prevState.selected === state.selected
                    && prevState.keywordCase == state.keywordCase
                    && !transaction.docChanged
                    && !selectionChanged;

                if (redundantUpdate) {
                    return prevState;
                }
                if (prevState.keywordCase !== state.keywordCase && state.scriptCompletion != null && state.scriptSession != null) {
                    state.scriptCompletion = completeAtCursor(state.scriptCompletion, completedScript(state, prevState, state.scriptSession), transaction.newDoc);
                    state.onUpdate(state);
                    return state;
                }
                externalUpdate = true;
            }
        }

        // No editor workbook at all?
        // Then abort early, nothing to do here
        if (state.scriptSession == null) {
            const hasProjectedEditorUpdate = transaction.effects.some(effect =>
                effect.is(DashQLUpdateEffect) && effect.value.editorUpdate != null
            );
            const isReadOnly = transaction.startState.facet(EditorState.readOnly);
            if ((transaction.docChanged || selectionChanged) && !hasProjectedEditorUpdate && !isReadOnly) {
                console.warn(`${LOG_PREFIX} ignored CodeMirror transaction without editor workbook`, {
                    scriptKey: state.scriptKey,
                    docChanged: transaction.docChanged,
                    selectionChanged,
                    documentLength: transaction.newDoc.length,
                    cursorOffset: selection,
                });
            }
            return state;
        }

        // Mirror the entire CodeMirror transaction through one portable editor event. Change ranges
        // are measured in the pre-change document; the selection is measured in the new document.
        if (transaction.docChanged || selectionChanged || lacksSelection(state.editorUpdate, newSelection.main)) {
            state = { ...state };
            const scriptSession = state.scriptSession!;
            // The version of the text that the document showed before the transaction, not the one of the session: a
            // session that changed meanwhile rejects the offsets of the document as stale
            const expectedTextVersion = state.textVersion ?? scriptSession.getTextVersion();
            const event = transactionToEditorEvent(transaction, expectedTextVersion);
            // A session of its own takes the event itself, the session of a workbook script only reads
            const update = state.applyEvent != null
                ? state.applyEvent(event, state.editorUpdate ?? null)
                : 'apply' in scriptSession ? (scriptSession as dashql.DashQLScriptSession).apply(event) : null;
            if ((update == null || update.status !== dashql.buffers.editor.EditorUpdateStatus.OK) && state.onStaleText != null) {
                // The document shows the text of the session again, the transaction is dropped
                console.warn(`${LOG_PREFIX} the session changed without the editor, showing its text again`, {
                    scriptKey: state.scriptKey,
                    expectedTextVersion,
                    status: update?.status,
                    statusMessage: update?.statusMessage,
                });
                state.onStaleText();
                return state;
            }
            if (update == null) {
                throw new Error('the editor event targets a session that the script no longer holds');
            }
            if (update.status !== dashql.buffers.editor.EditorUpdateStatus.OK) {
                console.error(`${LOG_PREFIX} native editor workbook rejected CodeMirror transaction`, {
                    scriptKey: state.scriptKey,
                    expectedTextVersion,
                    status: update.status,
                    statusMessage: update.statusMessage,
                });
                throw new Error(editorUpdateMessage(update));
            }
            state.editorUpdate = update;
            state.textVersion = update.textVersion;
            state.focus = state.scriptCompletion == null ? cursorFocus(update) : state.focus;
        }

        // The focus follows the candidate of the completion, and the cursor once the completion ends
        const scriptCompletion = updateCompletion(state.scriptCompletion, completedScript(state, prevState, state.scriptSession!), transaction);
        if (scriptCompletion !== state.scriptCompletion) {
            state = { ...state, scriptCompletion };
            state.focus = deriveFocus(state);
        }

        // Did anything change?
        // Then tell the user about it.
        // It's the responsibility of the user to persist anything here and cleanup whatever is now dead.
        // We cannot do that on behalf of the user since CodeMirror lacks "destroy" lifecycle hooks.
        if (prevState !== state && !externalUpdate) {
            state.onUpdate(state);
        }
        return state;
    },
});
