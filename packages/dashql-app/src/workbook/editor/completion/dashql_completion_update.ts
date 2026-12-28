import * as dashql from '@akohn/dashql';

import { Facet, StateEffect, type StateEffectType, type Text, Transaction } from '@codemirror/state';

import { computePatches, UpdatePatchStartingFrom } from './dashql_completion_patches.js';
import { DashQLCompletionStatus, type DashQLCompletionState } from './dashql_completion_state.js';

/// How a transaction of the editor changes its completion: the effects that start, step, accept and abort it, and the
/// edits that start, refresh or end it. `scriptEditorState` holds the completion next to the script.

export const DASHQL_COMPLETION_LIMIT = 10;

/// Disables completions, e.g. while the editor holds natural language instead of SQL.
/// Takes effect with the transaction after the one that enables it, abort a running completion along with it.
export const DashQLCompletionDisabled = Facet.define<boolean, boolean>({ combine: values => values.some(v => v) });

/// Effect to start a completion
export const DashQLCompletionStartEffect: StateEffectType<null> = StateEffect.define<null>();
/// Effect to stop a completion without applying
export const DashQLCompletionAbortEffect: StateEffectType<null> = StateEffect.define<null>();
/// Effect to select a completion candidate
export const DashQLCompletionSelectCandidateEffect: StateEffectType<null> = StateEffect.define<null>();
/// Effect to select a catalog object
export const DashQLCompletionSelectCatalogObjectEffect: StateEffectType<null> = StateEffect.define<null>();

/// Effect to select the next candidate
export const DashQLCompletionNextCandidateEffect: StateEffectType<null> = StateEffect.define<null>();
/// Effect to select the previous candidate
export const DashQLCompletionPreviousCandidateEffect: StateEffectType<null> = StateEffect.define<null>();
/// Effect to select the next candidate variant
export const DashQLCompletionNextCandidateVariantEffect: StateEffectType<null> = StateEffect.define<null>();
/// Effect to select the previous candidate variant
export const DashQLCompletionPreviousCandidateVariantEffect: StateEffectType<null> = StateEffect.define<null>();
/// Effect to select the candidate at an index of the list, e.g. the one that was clicked
export const DashQLCompletionPickCandidateEffect: StateEffectType<number> = StateEffect.define<number>();

type Cursor = NonNullable<dashql.buffers.editor.EditorUpdateT['primaryCursorState']>;

/// What the completion reads of the script of the editor
export interface CompletedScript {
    session: Pick<dashql.DashQLScriptSession, 'completeAtCursor'>;
    keywordCase: dashql.buffers.formatting.KeywordCase | undefined;
    /// The cursor after the transaction, null while a range is selected
    cursor: Cursor | null;
    /// The cursor before the transaction
    previousCursor: Cursor | null;
}

/// Ask the core for the candidates at the cursor. Null without candidates, the current completion stays if the core
/// can't complete.
export function completeAtCursor(
    current: DashQLCompletionState | null,
    script: Pick<CompletedScript, 'session' | 'keywordCase' | 'cursor'>,
    text: Text,
): DashQLCompletionState | null {
    const buffer = script.session.completeAtCursor(DASHQL_COMPLETION_LIMIT, script.keywordCase);
    if (buffer == null) return current;
    const completion = buffer.read();
    if (completion.candidatesLength() === 0) return null;
    return computePatches({
        status: DashQLCompletionStatus.AVAILABLE,
        passiveHint: isPassiveHint(completion),
        buffer,
        candidateId: 0,
        candidatePatch: [],
        catalogObjectId: 0,
        catalogObjectPatch: [],
    }, text, Number(script.cursor?.textOffset ?? 0), UpdatePatchStartingFrom.Candidate);
}

/// Is there no text yet that the candidates replace?
export function hasEmptyCompletionTarget(buffer: dashql.buffers.completion.Completion): boolean {
    const count = buffer.candidatesLength();
    if (count === 0) return false;
    const first = buffer.candidates(0)!;
    const targetLoc = first.targetLocation();
    return targetLoc != null && targetLoc.length() === 0;
}

// An empty target is only an inline hint, unless the position asks for a name
function isPassiveHint(buffer: dashql.buffers.completion.Completion): boolean {
    return hasEmptyCompletionTarget(buffer) && !buffer.dotCompletion();
}

/// The completion after a transaction, the same object if the transaction doesn't change it
export function updateCompletion(
    completion: DashQLCompletionState | null,
    script: CompletedScript,
    transaction: Transaction,
): DashQLCompletionState | null {
    // A selected range has no cursor to complete at, and the completion of an edit without a cursor is stale
    if (!transaction.newSelection.main.empty || (transaction.docChanged && script.cursor == null)) return null;
    if (script.cursor == null) return completion;
    if (transaction.startState.facet(DashQLCompletionDisabled)) return null;

    const next = applyEffects(completion, script, transaction);
    return transaction.docChanged && next === completion ? followEdit(completion, script, transaction) : next;
}

/// The effects that step through the candidates or the catalog objects of a candidate
const STEP_EFFECTS: [StateEffectType<null>, 1 | -1, UpdatePatchStartingFrom][] = [
    [DashQLCompletionNextCandidateEffect, 1, UpdatePatchStartingFrom.Candidate],
    [DashQLCompletionPreviousCandidateEffect, -1, UpdatePatchStartingFrom.Candidate],
    [DashQLCompletionNextCandidateVariantEffect, 1, UpdatePatchStartingFrom.CatalogObject],
    [DashQLCompletionPreviousCandidateVariantEffect, -1, UpdatePatchStartingFrom.CatalogObject],
];

/// Apply the completion effects of a transaction. A step, a pick and an abort end it, later effects are ignored.
function applyEffects(
    completion: DashQLCompletionState | null,
    script: CompletedScript,
    transaction: Transaction,
): DashQLCompletionState | null {
    const anchor = transaction.newSelection.main.anchor;
    for (const effect of transaction.effects) {
        if (effect.is(DashQLCompletionStartEffect)) {
            completion = completeAtCursor(completion, script, transaction.newDoc);
            continue;
        }
        // All other effects require an active completion
        if (completion == null) continue;
        if (effect.is(DashQLCompletionAbortEffect)) return null;

        const step = STEP_EFFECTS.find(([type]) => effect.is(type));
        if (step != null) return stepCompletion(completion, step[1], step[2], transaction);

        const buffer = completion.buffer.read();
        if (effect.is(DashQLCompletionPickCandidateEffect)) {
            if (effect.value < 0 || effect.value >= buffer.candidatesLength()) return completion;
            // Like the steps to the candidate, starting at its first catalog object
            const picked = { ...completion, candidateId: effect.value, catalogObjectId: 0, navigated: true };
            return computePatches(picked, transaction.newDoc, anchor, UpdatePatchStartingFrom.Candidate);
        }
        if (effect.is(DashQLCompletionSelectCandidateEffect)) {
            if (completion.candidateId >= buffer.candidatesLength()) return null;
            completion = computePatches({
                ...completion,
                status: DashQLCompletionStatus.SELECTED_CANDIDATE,
                candidatePatch: [],
                catalogObjectPatch: [],
            }, transaction.newDoc, anchor, UpdatePatchStartingFrom.CatalogObject);
        } else if (effect.is(DashQLCompletionSelectCatalogObjectEffect)) {
            if (completion.candidateId >= buffer.candidatesLength()) return null;
            if (completion.catalogObjectId >= buffer.candidates(completion.candidateId)!.catalogObjectsLength()) return null;
            completion = {
                ...completion,
                status: DashQLCompletionStatus.SELECTED_CATALOG_OBJECT,
                candidatePatch: [],
                catalogObjectPatch: [],
            };
        }
    }
    return completion;
}

/// Step to the next or the previous candidate, or to the next or the previous catalog object of the candidate, wrapping
/// around at the ends. A candidate starts at its first catalog object. A step marks the completion as navigated.
function stepCompletion(
    completion: DashQLCompletionState,
    step: 1 | -1,
    target: UpdatePatchStartingFrom,
    transaction: Transaction,
): DashQLCompletionState {
    const buffer = completion.buffer.read();
    const count = target === UpdatePatchStartingFrom.Candidate
        ? buffer.candidatesLength()
        : buffer.candidates(completion.candidateId)?.catalogObjectsLength() ?? 0;
    if (count <= 1) {
        return completion;
    }
    const next = target === UpdatePatchStartingFrom.Candidate
        ? { ...completion, candidateId: (completion.candidateId + step + count) % count, catalogObjectId: 0, navigated: true }
        : { ...completion, catalogObjectId: (completion.catalogObjectId + step + count) % count, navigated: true };
    return computePatches(next, transaction.newDoc, transaction.newSelection.main.anchor, target);
}

/// The completion after an edit without a completion effect: typing starts one or refreshes the running one, an edit
/// after an accepted candidate ends it
function followEdit(
    completion: DashQLCompletionState | null,
    script: CompletedScript,
    transaction: Transaction,
): DashQLCompletionState | null {
    const { cursor, previousCursor } = script;
    if (typingAtTokenStart(transaction, previousCursor)) return null;
    if (transaction.isUserEvent('delete.backward') && !insideCompletableToken(previousCursor)) return null;

    const available = completion?.status === DashQLCompletionStatus.AVAILABLE;
    if (!available) {
        return userEventCanStartCompletion(transaction, previousCursor)
            ? completeAtCursor(completion, script, transaction.newDoc)
            : null;
    }
    // If a delete left the cursor between tokens, the word the hint was anchored on is gone.
    // Clear the completion instead of regenerating it.
    const cursorBetweenTokens =
        cursor?.scannerRelativePosition === dashql.buffers.cursor.RelativeSymbolPosition.AFTER_SYMBOL ||
        cursor?.scannerRelativePosition === dashql.buffers.cursor.RelativeSymbolPosition.BEFORE_SYMBOL;
    const isDelete = transaction.annotation(Transaction.userEvent)?.startsWith('delete.') ?? false;
    if (isDelete && cursorBetweenTokens) return null;
    return completeAtCursor(completion, script, transaction.newDoc);
}

function typingAtTokenStart(transaction: Transaction, previousCursor: Cursor | null): boolean {
    return transaction.isUserEvent('input.type')
        && transaction.startState.selection.main.empty
        && previousCursor?.scannerRelativePosition === dashql.buffers.cursor.RelativeSymbolPosition.BEGIN_OF_SYMBOL
        && previousCursor.scannerSymbolCompletable;
}

function insideCompletableToken(cursor: Cursor | null): boolean {
    switch (cursor?.scannerRelativePosition) {
        case dashql.buffers.cursor.RelativeSymbolPosition.MID_OF_SYMBOL:
        case dashql.buffers.cursor.RelativeSymbolPosition.END_OF_SYMBOL:
            return cursor.scannerSymbolCompletable;
        default:
            return false;
    }
}

// Does a user event trigger completions? For the events, refer to https://codemirror.net/docs/ref/
function userEventCanStartCompletion(transaction: Transaction, previousCursor: Cursor | null): boolean {
    switch (transaction.annotation(Transaction.userEvent)) {
        case 'delete.selection':
            // Deleting a selection before the cursor can leave the same token under the caret.
            return transaction.changes.mapPos(Number(previousCursor?.textOffset ?? 0)) !== transaction.newSelection.main.head
                || insideCompletableToken(previousCursor);
        case 'delete.forward':
            return true;
        case 'delete.backward':
            return insideCompletableToken(previousCursor);
        case 'input.paste':
        case 'delete.cut':
        case 'input.drop':
            return false;
    }
    return transaction.isUserEvent('input.type');
}
