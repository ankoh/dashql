import * as dashql from '@akohn/dashql';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { DashQLDiffHintPlugin } from './dashql_diff_hint.js';
import { DashQLProcessorPlugin, DashQLUpdateEffect } from './dashql_processor.js';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;

let dql: dashql.DashQL;
beforeAll(async () => {
    dql = await dashql.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED });
});
afterEach(() => {
    dql.resetUnsafe();
});

const PRIOR_TEXT = 'select a from t where x = 1;';
const NEW_TEXT = 'select a from t where x = 2;';

/// An editor that holds the new text of a rewrite, with the diff from the prior text pending, its owner resolves the
/// diff with the spy
function createDiffEditor(pending: boolean, owned = true) {
    const catalog = dql.createCatalog();
    const scriptSession = dql.createScriptSession(catalog);
    scriptSession.replaceText(scriptSession.getTextVersion(), PRIOR_TEXT);
    scriptSession.analyze();
    const target = dql.createScript(dql.createCatalog());
    target.insertTextAt(0, NEW_TEXT);
    target.parse();
    const diffBuffer = scriptSession.computeDiff(target);
    scriptSession.replaceText(scriptSession.getTextVersion(), NEW_TEXT);
    const editorUpdate = scriptSession.analyze();

    const resolveDiff = vi.fn<(accept: boolean) => void>();
    const view = new EditorView({
        state: EditorState.create({
            doc: NEW_TEXT,
            selection: EditorSelection.cursor(0),
            extensions: [DashQLProcessorPlugin, DashQLDiffHintPlugin],
        }),
        parent: document.body,
    });
    view.dispatch({
        effects: DashQLUpdateEffect.of({
            scriptKey: scriptSession.getCatalogEntryId(),
            scriptSession,
            editorUpdate,
            scriptCompletion: null,
            scriptPendingDiff: pending ? { priorText: PRIOR_TEXT, diffBuffer } : null,
            resolveDiff: owned ? resolveDiff : undefined,
            onUpdate: () => { },
        }),
    });
    return { view, resolveDiff };
}

function pressKey(view: EditorView, key: string): boolean {
    return runScopeHandlers(view, new KeyboardEvent('keydown', { key }), 'editor');
}

describe('the pending diff of a rewrite', () => {
    it('lets Enter accept and Escape reject through the owner of the script', () => {
        const { view, resolveDiff } = createDiffEditor(true);
        expect(pressKey(view, 'Enter')).toBe(true);
        expect(resolveDiff).toHaveBeenLastCalledWith(true);
        expect(pressKey(view, 'Escape')).toBe(true);
        expect(resolveDiff).toHaveBeenLastCalledWith(false);
        // The owner clears the diff with its next update, the editor keeps the text until then
        expect(view.state.doc.toString()).toBe(NEW_TEXT);
        expect(view.state.field(DashQLProcessorPlugin).scriptPendingDiff).not.toBeNull();
        view.destroy();
    });

    it('lets the keys fall through without a pending diff', () => {
        const { view, resolveDiff } = createDiffEditor(false);
        expect(pressKey(view, 'Enter')).toBe(false);
        expect(pressKey(view, 'Escape')).toBe(false);
        expect(resolveDiff).not.toHaveBeenCalled();
        expect(view.state.doc.toString()).toBe(NEW_TEXT);
        view.destroy();
    });

    it('lets the keys fall through without an owner that resolves the diff', () => {
        const { view } = createDiffEditor(true, false);
        expect(pressKey(view, 'Escape')).toBe(false);
        view.destroy();
    });
});
