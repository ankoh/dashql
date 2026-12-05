import * as React from 'react';
import * as styles from './workbook_console.module.css';
import type { EditorView } from '@codemirror/view';

import { useOptionalRuntime, useScriptReferences } from '@akohn/dashql-react/hooks';
import { useScriptModel } from '@akohn/dashql-react/models/script_model';
import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { scriptDisplayName } from '@akohn/dashql/platform/workbook/script_types';
import type { ModifyWorkbookScripts, WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { useAppConfig } from '../../config/app_config.js';
import type { RenameDraftReferences } from '../attachment_rename.js';
import { ScriptEntryHeader } from '../feed/script_entry_header.js';
import { insertTableParameter, WorkbookAttachments } from '../feed/workbook_attachments.js';
import { WorkbookInputStrip } from '../inputs/workbook_input_strip.js';
import { WorkbookConnectionStrip } from '../connections/workbook_connection_strip.js';
import { createScriptAction } from '../scripts/script_creation.js';
import { ScriptEditor } from '../scripts/script_editor.js';
import { useScriptSelection, useSelectedScriptKey } from '../scripts/script_selection.js';
import { useWorkbookReadOnly } from '../workbook_read_only.js';
import { ConsoleLayout, type ConsoleTab } from './console_layout.js';
import { SqlKeyBar } from '../editor/sql_key_bar.js';
import { ConsoleResults } from './console_results.js';

export interface WorkbookConsoleProps {
    workbookScripts: WorkbookScripts;
    modifyWorkbookScripts: ModifyWorkbookScripts;
    /// The connections of the workbook, those of its scripts and the pending one
    scriptConnections: ReadonlyMap<string, ConnectionState>;
    /// The connection that the next script runs on, it reads the attachments
    connection: ConnectionState | null;
    /// Renames the references in the draft of the composer, for renamed attachments
    draftRenameRef?: React.RefObject<RenameDraftReferences | null>;
    /// Run the active script with what it needs, like Execute of the bar. The keys of SQL have no Run without it.
    onRun?: () => void;
}

/// The console of a workbook: a tab per script, the active tab is the selected script of the workbook. The editor of
/// the script shows over the results of its latest query, the parameters and the attachments of the workbook in the
/// sidebar.
export function WorkbookConsole(props: WorkbookConsoleProps): React.ReactElement {
    const { workbookScripts, modifyWorkbookScripts, scriptConnections } = props;
    const workbookId = workbookScripts.workbookId;
    const selection = useScriptSelection();
    const selectedKey = useSelectedScriptKey(workbookId);
    const { scriptOrder, scriptKeys } = workbookScripts;
    const tabs = React.useMemo<ConsoleTab[]>(() => scriptOrder.flatMap((fileName, index) => {
        const scriptKey = scriptKeys[index];
        return scriptKey == null ? [] : [{ scriptKey, label: scriptDisplayName(fileName) }];
    }), [scriptOrder, scriptKeys]);
    const selectTab = React.useCallback((scriptKey: number) => selection.select(workbookId, scriptKey), [selection, workbookId]);

    // A read-only workbook adds no scripts and runs none
    const readOnly = useWorkbookReadOnly();
    // A created script is selected, its editor takes the focus once it is there
    const focusScript = React.useRef<number | null>(null);
    const addTab = React.useCallback(() => {
        const outcome = modifyWorkbookScripts(createScriptAction({}));
        if (!outcome.ok || typeof outcome.id !== 'number') return;
        focusScript.current = outcome.id;
        selection.select(workbookId, outcome.id);
    }, [modifyWorkbookScripts, selection, workbookId]);

    const model = useScriptModel(workbookId, selectedKey);
    const scriptKey = model?.script.scriptKey ?? null;
    const references = useScriptReferences(workbookId, scriptKey);
    const [editorView, setEditorView] = React.useState<EditorView | null>(null);
    React.useEffect(() => {
        if (editorView == null || focusScript.current == null || focusScript.current !== scriptKey) return;
        focusScript.current = null;
        editorView.focus();
    }, [editorView, scriptKey]);
    // A mention of an attachment writes its table parameter into the editor of the active script
    const attachmentsVisible = useAppConfig()?.settings?.experimental_file_attachments === true;
    const runtime = useOptionalRuntime();
    const mentionAttachment = React.useCallback((name: string) => {
        if (editorView != null && runtime != null) insertTableParameter(editorView, runtime.core, name);
    }, [editorView, runtime]);

    return (
        <ConsoleLayout
            tabs={tabs}
            activeTab={scriptKey}
            onSelectTab={selectTab}
            // A run of the script shows its results on a compact window
            runKey={model?.query?.queryId ?? null}
            onAddTab={readOnly ? undefined : addTab}
            header={() => scriptKey != null && (
                // The entry header hides its optional controls when it gets narrow
                <div className={styles.header_container}>
                    <ScriptEntryHeader
                        workbookScripts={workbookScripts}
                        modifyWorkbookScripts={modifyWorkbookScripts}
                        scriptKey={scriptKey}
                        scriptConnections={scriptConnections}
                        scriptReferences={references}
                        editorView={editorView}
                        // The script runs from the bar of the workbook, with what it needs
                        execute={false}
                        className={styles.header}
                    />
                </div>
            )}
            editor={() => scriptKey != null && (
                <ScriptEditor
                    key={scriptKey}
                    workbookId={workbookId}
                    scriptKey={scriptKey}
                    className={styles.editor}
                    setView={setEditorView}
                />
            )}
            results={() => model != null && <ConsoleResults model={model} />}
            keyBar={() => scriptKey != null && (
                <SqlKeyBar editor={editorView} onRun={readOnly ? undefined : props.onRun} />
            )}
            sidebar={() => (
                <>
                    <WorkbookConnectionStrip workbookId={workbookId} className={styles.inputs} />
                    <WorkbookInputStrip workbookId={workbookId} modifyWorkbookScripts={modifyWorkbookScripts} className={styles.inputs} />
                    {attachmentsVisible && (
                        <WorkbookAttachments
                            workbookScripts={workbookScripts}
                            connection={props.connection}
                            draftRenameRef={props.draftRenameRef}
                            onMention={mentionAttachment}
                            column
                        />
                    )}
                </>
            )}
        />
    );
}
