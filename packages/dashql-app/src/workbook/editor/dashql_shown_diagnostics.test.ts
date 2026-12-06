import * as dashql from '@akohn/dashql';

import { EditorSelection, EditorState, type TransactionSpec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DashQLCursorDiagnosticsPlugin } from './dashql_cursor_diagnostics.js';
import { DashQLProcessorPlugin, DashQLUpdateEffect } from './dashql_processor.js';
import { DashQLShownDiagnosticsPlugin, shownDiagnostics } from './dashql_shown_diagnostics.js';
import { ScriptReferenceKind } from '@akohn/dashql/platform/workbook/script_reference_check';
import { DashQLScriptReferencesEffect, DashQLScriptReferencesPlugin, editorDiagnostics } from './dashql_script_references.js';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;

let dql: dashql.DashQL | null = null;
beforeAll(async () => {
    dql = await dashql.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED });
});

describe('Shown diagnostics', () => {
    let parent: HTMLElement;
    let view: EditorView | null = null;
    beforeEach(() => {
        parent = document.createElement('div');
        document.body.appendChild(parent);
    });
    afterEach(() => {
        view?.destroy();
        view = null;
        parent.remove();
        dql!.resetUnsafe();
    });

    function mount(text: string, cursor: number): EditorView {
        const scriptSession = dql!.createScriptSession(dql!.createCatalog());
        scriptSession.replaceText(0n, text);
        view = new EditorView({
            parent,
            state: EditorState.create({
                doc: text,
                selection: EditorSelection.cursor(cursor),
                extensions: [DashQLProcessorPlugin, DashQLScriptReferencesPlugin, DashQLShownDiagnosticsPlugin, DashQLCursorDiagnosticsPlugin],
            }),
        });
        view.dispatch({
            effects: DashQLUpdateEffect.of({
                scriptKey: scriptSession.getCatalogEntryId(),
                scriptSession,
                editorUpdate: scriptSession.analyze(),
                scriptCompletion: null,
                scriptPendingDiff: null,
                textVersion: scriptSession.getTextVersion(),
                onUpdate: () => {},
            }),
        });
        return view;
    }
    /// Type at the cursor
    const type = (view: EditorView, insert: string, spec: TransactionSpec = {}) => {
        const from = view.state.selection.main.head;
        view.dispatch({ changes: { from, insert }, selection: EditorSelection.cursor(from + insert.length), userEvent: 'input.type', ...spec });
    };
    const shownLines = (view: EditorView) => (shownDiagnostics(view.state) ?? [])
        .map(diagnostic => view.state.doc.lineAt(Number(diagnostic.textSpan!.offset)).number);

    it('holds a new error on the line below back while the user types, until the cursor moves', () => {
        const view = mount('select 1\nfrom foo', 8);
        expect(editorDiagnostics(view.state) ?? []).toEqual([]);
        // The parser reports the missing expression at the `from` of the next line
        type(view, ',');
        expect(editorDiagnostics(view.state)!.length).toBeGreaterThan(0);
        expect(shownLines(view)).toEqual([]);
        // Typing on keeps it back, finishing the expression removes it
        type(view, ' ');
        expect(shownLines(view)).toEqual([]);
        view.dispatch({ selection: EditorSelection.cursor(0), userEvent: 'select' });
        expect(shownLines(view)).toEqual([2]);
    });

    it('keeps the errors that showed before the edit where the edit moves them and removes the fixed ones', () => {
        const view = mount('select 1;\nselect * from where;', 0);
        expect(shownLines(view)).toEqual([2]);
        // A statement before the error, the error moves down
        type(view, 'select 3;\n');
        expect(shownLines(view)).toEqual([3]);
        // Fixing the error removes it without a move of the cursor
        const where = view.state.doc.toString().indexOf('where');
        view.dispatch({ changes: { from: where, to: where + 5, insert: 'foo' }, userEvent: 'input.type' });
        expect(shownLines(view)).toEqual([]);
    });

    it('shows the error of a script reference again once the edited text is checked, a new one waits', () => {
        const view = mount('select 1;\nselect * from :gone;', 8);
        /// The report of the references of the text now, none finds its script
        const check = () => {
            const marks = [...view.state.doc.toString().matchAll(/:\w+/g)].map(match => ({
                from: match.index, to: match.index + match[0].length, parameter: match[0].slice(1),
                target: null, attachment: null, kind: ScriptReferenceKind.Invalid, errors: [`no script ${match[0]}`],
            }));
            const textVersion = view.state.field(DashQLProcessorPlugin).editorUpdate!.textVersion;
            view.dispatch({ effects: DashQLScriptReferencesEffect.of({ textVersion, marks }) });
        };
        check();
        expect(shownLines(view)).toEqual([2]);
        // The errors of the last report are gone until the new text is checked
        type(view, ';\nselect 2');
        expect(editorDiagnostics(view.state) ?? []).toEqual([]);
        type(view, ' from :new');
        check();
        expect(editorDiagnostics(view.state)).toHaveLength(2);
        expect(shownLines(view)).toEqual([3]);
        view.dispatch({ selection: EditorSelection.cursor(0), userEvent: 'select' });
        expect(shownLines(view)).toEqual([2, 3]);
    });

    it('shows all errors once the editor loses the focus', async () => {
        const view = mount('select 1\nfrom foo', 8);
        view.focus();
        type(view, ',');
        expect(shownLines(view)).toEqual([]);
        view.contentDOM.blur();
        await vi.waitFor(() => expect(shownLines(view)).toEqual([2]));
    });

    it('leaves the session alone once the editor is destroyed with the focus', async () => {
        const mounted = mount('select 1\nfrom foo', 8);
        mounted.focus();
        type(mounted, ',');
        await vi.waitFor(() => expect(mounted.hasFocus).toBe(true));
        const dispatch = vi.spyOn(mounted, 'dispatch');
        mounted.destroy();
        view = null;
        // CodeMirror looks at the focus 10 ms after the blur
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(dispatch).not.toHaveBeenCalled();
    });

    it('shows the tooltip of the error under the cursor in the body, only with the focus', async () => {
        const view = mount('select * from where', 0);
        const offset = Number(editorDiagnostics(view.state)![0].textSpan!.offset);
        view.dispatch({ selection: EditorSelection.cursor(offset), userEvent: 'select' });
        const tooltip = () => document.querySelector<HTMLElement>('.cm-tooltip-cursor-diagnostics');
        expect(tooltip()).not.toBeNull();
        // The editor and its card don't clip it
        expect(parent.contains(tooltip())).toBe(false);
        // Its container covers nothing of the page
        expect(getComputedStyle(tooltip()!.parentElement!).display).toBe('contents');
        expect(tooltip()!.hidden).toBe(true);
        view.focus();
        await vi.waitFor(() => expect(tooltip()!.hidden).toBe(false));
        view.destroy();
        expect(tooltip()).toBeNull();
    });
});
