import * as React from 'react';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';
import { createTestRuntime, type TestRuntime } from '@akohn/dashql/runtime/testing/test_runtime';
import { RuntimeContextProvider } from '@akohn/dashql-react/hooks';
import { AppConfigProvider } from '../../config/app_config.js';
import { LoggerProvider } from '../../host/logger_provider.js';
import { DashQLProcessorPlugin } from '../editor/dashql_processor.js';
import { ScriptEditor, type ScriptEditorProps } from './script_editor.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const TEXT = 'SELECT\n    1;';

describe('ScriptEditor', () => {
    let runtime: TestRuntime;
    let workbookId: string;
    let scriptKey: number;
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(async () => {
        runtime = await createTestRuntime();
        await runtime.addConnection({ connectionId: 'main', params: { hyper: {} } as ConnectionParams });
        const workbook = runtime.addWorkbook('main', [['query.sql', TEXT]]);
        workbookId = workbook.workbookId;
        scriptKey = workbook.scriptKeys[0];
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        act(() => root.unmount());
        container.remove();
        await runtime.destroy();
    });

    const render = (props: Partial<ScriptEditorProps> = {}) => act(() => root.render(
        <LoggerProvider>
            <AppConfigProvider>
                <RuntimeContextProvider value={runtime}>
                    <ScriptEditor workbookId={workbookId} scriptKey={scriptKey} {...props} />
                </RuntimeContextProvider>
            </AppConfigProvider>
        </LoggerProvider>,
    ));

    it('seeds CodeMirror with the loaded script before its first layout', () => {
        const createState = vi.spyOn(EditorState, 'create');
        try {
            render({ autoHeight: true });
            expect(createState.mock.calls[0][0]?.doc).toBe(TEXT);
        } finally {
            createState.mockRestore();
        }
        expect(container.querySelector<HTMLElement>('.cm-editor')!.parentElement!.style.height).toBe('auto');
    });

    it('tells the runtime which script it shows, the runtime analyzes it when it is outdated', () => {
        const dispatch = vi.spyOn(runtime, 'dispatch');
        render();
        const shown = dispatch.mock.calls.filter(([, action]) => action.kind === 'showScript');
        expect(shown).toEqual([[{ workbook: workbookId }, { kind: 'showScript', value: { scriptKey, selected: true } }]]);
        dispatch.mockClear();
        act(() => root.render(<div />));
        expect(dispatch).toHaveBeenCalledWith({ workbook: workbookId }, { kind: 'hideScript', value: { scriptKey, selected: true } });
    });

    describe('line wrapping', () => {
        async function renderBoundEditor(props: { lineWrapping?: boolean }): Promise<EditorView> {
            let view: EditorView | null = null;
            render({ autoHeight: true, setView: v => { view = v; }, ...props });
            // The script binds once the app config is there and replaces the state that the view was mounted with
            await waitForRender(() => expect(view!.state.field(DashQLProcessorPlugin).scriptSession).toBe(runtime.store.get('script', scriptKey)!.scriptSession));
            return view!;
        }

        it('keeps wrapping after binding the script replaced the editor state', async () => {
            const view = await renderBoundEditor({ lineWrapping: true });
            expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(true);
        });

        it('does not wrap unless asked to', async () => {
            const view = await renderBoundEditor({});
            expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(false);
        });
    });
});
