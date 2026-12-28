import * as React from 'react';
import * as dashql from '@akohn/dashql';
import * as themes from './themes/index.js';

import { Compartment, EditorState, Extension, Prec } from '@codemirror/state';
import { EditorView, drawSelection, keymap, placeholder, type KeyBinding } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, insertNewlineAndIndent } from '@codemirror/commands';

import { CodeMirrorSearchExtensions } from './codemirror.js';
import { DashQLExtensions, DashQLFocusCompletionEffect } from './dashql_extension.js';
import { DashQLInlineDiagnosticsPlugin } from './dashql_inline_diagnostics.js';
import { scriptEditorState, DashQLUpdateEffect } from './script_editor_state.js';
import { DashQLCompletionAbortEffect } from './completion/dashql_completion_update.js';
import { ScriptEditorChange } from './completion/dashql_completion_state.js';

/// Callbacks of the prompt editor, read through a ref so the editor extensions are built only once.
interface PromptEditorCallbacks {
    /// Called with the current text when the user submits the prompt
    onSubmit?: (text: string) => void;
    /// Called with the current text whenever the document changes
    onTextChange?: (text: string) => void;
    /// Called with every editor update of the script session
    onEditorUpdate?: (update: dashql.buffers.editor.EditorUpdateT) => void;
}

/// The SQL assistance: completion, highlighting and auto-closing.
/// An empty prompt shows its placeholder rather than a completion hint. A draft shows no messages of its diagnostics
/// at the ends of its lines, its script does once it is created.
const SQL_ASSIST_EXTENSIONS = DashQLExtensions.filter(extension => extension !== DashQLFocusCompletionEffect && extension !== scriptEditorState
    && extension !== DashQLInlineDiagnosticsPlugin);
/// The parts of a prompt that change without a new view. A compartment is a key into the state of a view, the prompts
/// share them.
const PLACEHOLDER = new Compartment();
const ASSIST = new Compartment();
const EDITABILITY = new Compartment();

/// Create CodeMirror extensions for a prompt editor.
/// This is a minimal setup without line numbers and gutters that grows with its content.
/// Long lines wrap, the prompt scrolls beyond its maximum height without showing scrollbars.
/// Enter submits, Shift+Enter inserts a newline. The keys of the caller come before them.
function createPromptExtensions(configurable: Extension[], callbacks: React.RefObject<PromptEditorCallbacks>, keys: readonly KeyBinding[]): Extension[] {
    const submit = (view: EditorView) => {
        const text = view.state.doc.toString();
        if (text.trim().length > 0) {
            callbacks.current?.onSubmit?.(text);
        }
        return true;
    };
    return [
        themes.xcode,
        drawSelection(),
        history(),
        // The editor follows the script with any assistance, the editor updates of the script session are reported
        scriptEditorState,
        ...CodeMirrorSearchExtensions,
        // Below the completion keymap (Prec.highest), above the default Enter binding
        Prec.high(keymap.of([...keys])),
        Prec.high(keymap.of([
            { key: 'Enter', run: submit },
            { key: 'Mod-Enter', run: submit },
            { key: 'Shift-Enter', run: insertNewlineAndIndent },
        ])),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        ...configurable,
        EditorView.updateListener.of(update => {
            if (update.docChanged) {
                callbacks.current?.onTextChange?.(update.state.doc.toString());
            }
        }),
        EditorView.lineWrapping,
        EditorView.theme({
            '&': { minHeight: '24px', backgroundColor: 'transparent' },
            '&.cm-focused': { outline: 'none' },
            // The lines have no padding and the cursor sits slightly left of its position.
            // The scroller reaches 1px further out, it would clip the cursor at the start of a line otherwise.
            '.cm-scroller': { overflow: 'auto', maxHeight: 'var(--prompt_editor_max_height, 40vh)', scrollbarWidth: 'none', paddingLeft: '1px', marginLeft: '-1px' },
            '.cm-content': { minHeight: '24px', padding: '0' },
            '.cm-line': { padding: '0' },
            '.cm-gutters': { display: 'none' },
        }),
    ];
}

export interface PromptEditorProps {
    /// The script session that backs analysis and completion, null while it is being set up
    scriptSession: dashql.DashQLScriptSession | null;
    /// The text shown while the prompt is empty
    placeholder: string;
    /// The keyword case for completions
    keywordCase?: dashql.buffers.formatting.KeywordCase;
    /// The class name of the container
    className?: string;
    /// Called with the current text when the user submits the prompt
    onSubmit?: (text: string) => void;
    /// Called with the current text whenever the document changes
    onTextChange?: (text: string) => void;
    /// Called with every editor update of the script session, e.g. to tell SQL from natural language
    onEditorUpdate?: (update: dashql.buffers.editor.EditorUpdateT) => void;
    /// Replaces the SQL assistance, e.g. to assist natural language
    assist?: Extension;
    /// Receives the CodeMirror view once it is mounted
    setView?: (view: EditorView | null) => void;
    /// Does the prompt refuse edits? It keeps its text and doesn't take the focus then.
    readOnly?: boolean;
    /// Keys that come before Enter and the default keys, below the keys of a completion. Read when the editor mounts.
    keys?: readonly KeyBinding[];
}

/// The extensions of a prompt that refuses edits or takes them
function editability(readOnly: boolean): Extension {
    return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];
}

/// A minimal SQL prompt backed by CodeMirror and wired with a DashQL script session.
///
/// The workbook belongs to the caller, a replaced workbook can be destroyed in an effect. It is not a
/// workbook script, so analysis results are kept local to the editor and never loaded into the catalog.
export const PromptEditor: React.FC<PromptEditorProps> = (props) => {
    const callbacks = React.useRef<PromptEditorCallbacks>({});
    callbacks.current = { onSubmit: props.onSubmit, onTextChange: props.onTextChange, onEditorUpdate: props.onEditorUpdate };

    // Create the CodeMirror view when the DOM node is mounted
    const [editorNode, setEditorNode] = React.useState<HTMLDivElement | null>(null);
    const [editorView, setEditorView] = React.useState<EditorView | null>(null);
    // The view starts with the placeholder, the assistance and the editability of the render that mounts it
    const createView = React.useEffectEvent((editorNode: HTMLDivElement) => {
        const configurable = [
            PLACEHOLDER.of(placeholder(props.placeholder)),
            ASSIST.of(props.assist ?? SQL_ASSIST_EXTENSIONS),
            EDITABILITY.of(editability(props.readOnly ?? false)),
        ];
        return new EditorView({
            state: EditorState.create({ extensions: createPromptExtensions(configurable, callbacks, props.keys ?? []) }),
            parent: editorNode,
        });
    });
    React.useEffect(() => {
        if (editorNode == null) {
            return;
        }
        const view = createView(editorNode);
        setEditorView(view);
        return () => {
            view.destroy();
            setEditorView(null);
        };
    }, [editorNode]);

    // Swap the placeholder, the assistance and the editability without recreating the view
    React.useEffect(() => {
        editorView?.dispatch({ effects: PLACEHOLDER.reconfigure(placeholder(props.placeholder)) });
    }, [editorView, props.placeholder]);
    React.useEffect(() => {
        if (editorView == null || editorView.state.readOnly === (props.readOnly ?? false)) return;
        editorView.dispatch({
            effects: [
                EDITABILITY.reconfigure(editability(props.readOnly ?? false)),
                // An open completion would still apply to a prompt that refuses edits
                DashQLCompletionAbortEffect.of(null),
            ],
        });
    }, [editorView, props.readOnly]);
    React.useEffect(() => {
        if (editorView == null) return;
        const next = props.assist ?? SQL_ASSIST_EXTENSIONS;
        if (ASSIST.get(editorView.state) === next) return;
        editorView.dispatch({
            effects: [
                ASSIST.reconfigure(next),
                // A SQL completion makes no sense with a different assistance
                ...(props.assist != null ? [DashQLCompletionAbortEffect.of(null)] : []),
            ],
        });
    }, [editorView, props.assist]);

    // Forward the view
    const { setView } = props;
    React.useEffect(() => {
        setView?.(editorView);
    }, [editorView, setView]);

    // Bind the script session to the editor.
    // A new workbook (e.g. after the connection catalog changed) takes over the current text. The
    // binding is a layout effect, the caller may destroy the previous workbook in a regular effect.
    React.useLayoutEffect(() => {
        const scriptSession = props.scriptSession;
        if (editorView == null || scriptSession == null) {
            return;
        }
        const text = editorView.state.doc.toString();
        // The draft session is the editor's own, no workbook holds it
        if (scriptSession.getText() !== text) {
            const replaced = scriptSession.replaceText(scriptSession.getTextVersion(), text);
            if (replaced.status !== dashql.buffers.editor.EditorUpdateStatus.OK) {
                throw new Error(`Failed to replace the text of the draft: ${replaced.statusMessage ?? replaced.status}`);
            }
        }
        const onUpdate = (update: ScriptEditorChange) => {
            if (update.editorUpdate != null) {
                callbacks.current?.onEditorUpdate?.(update.editorUpdate);
            }
        };
        editorView.dispatch({
            effects: DashQLUpdateEffect.of({
                scriptKey: scriptSession.getCatalogEntryId(),
                scriptSession,
                editorUpdate: scriptSession.analyze(),
                scriptCompletion: null,
                scriptPendingDiff: null,
                keywordCase: props.keywordCase,
                onUpdate,
            }),
        });
    }, [editorView, props.scriptSession, props.keywordCase]);

    return <div className={props.className} ref={setEditorNode} />;
};
