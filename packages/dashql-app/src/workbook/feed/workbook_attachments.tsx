import * as React from 'react';
import type * as dashql from '@akohn/dashql';
import type { EditorView } from '@codemirror/view';
import * as styles from './workbook_attachments.module.css';

import { useOptionalRuntime, useViewSelector } from '@akohn/dashql-react/hooks';
import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import type { WorkbookDerived, WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { useLogger } from '../../host/logger_provider.js';
import { useStorageReader } from '../../storage/storage_provider.js';
import { renameAttachment, type RenameDraftReferences } from '../attachment_rename.js';
import { insertMentionAtCursor } from '../editor/editor_focus.js';
import { StageSection } from '../stage_section.js';
import { SCRIPT_REFERENCE_PREFIX } from './script_references.js';
import { WorkbookDataCard } from './workbook_data_card.js';

const LOG_CTX = 'workbook_attachments';
const NO_ATTACHMENTS: readonly dashql.WorkbookAttachmentView[] = [];
const NO_FILE_NAMES: readonly string[] = [];
/// The attachments whose table parameter has the name of a script, they keep their identity while they are the same
const selectCollidingAttachments = (derived: WorkbookDerived | null) => derived?.collidingAttachments ?? NO_FILE_NAMES;

/// Write the table parameter of a script or an attachment at the cursor of an editor, quoted where the core needs it
export function insertTableParameter(view: EditorView, core: dashql.DashQL, name: string): void {
    insertMentionAtCursor(view, `${SCRIPT_REFERENCE_PREFIX}${core.quoteIdentifier(name)}`);
}

interface WorkbookAttachmentsProps {
    workbookScripts: WorkbookScripts;
    /// The connection that reads the attachments
    connection: ConnectionState | null;
    /// Renames the references in the draft of the composer
    draftRenameRef?: React.RefObject<RenameDraftReferences | null>;
    /// Write the table parameter of an attachment
    onMention: (name: string) => void;
    /// An error of the parent, e.g. of a file that it attached
    error?: string | null;
    /// The cards in a column, in the sidebar of the console. Otherwise they scroll sideways in a drawer, at the head
    /// of the feed.
    column?: boolean;
}

/// The attachments of a workbook as cards that rename, mention and detach them. The section appears with the first
/// attachment, a file dropped on the page or picked in the menu of the feed. Render it only when the attachments are
/// visible, an experimental setting.
export function WorkbookAttachments(props: WorkbookAttachmentsProps): React.ReactElement | null {
    const { workbookScripts, draftRenameRef } = props;
    const workbookId = workbookScripts.workbookId;
    const attachments = workbookScripts.attachments ?? NO_ATTACHMENTS;
    // The runtime derives the collisions again when an analysis changes
    const colliding = useViewSelector('workbookDerived', workbookId, selectCollidingAttachments);
    const runtime = useOptionalRuntime();
    const storageReader = useStorageReader();
    const logger = useLogger();
    const [renameError, setRenameError] = React.useState<string | null>(null);
    // An attachment renames like a script, the scripts and the draft that read it follow
    const rename = React.useCallback((fileName: string, name: string) => {
        if (runtime == null) return;
        setRenameError(null);
        void renameAttachment(runtime, workbookScripts, fileName, name, draftRenameRef?.current).catch(e => {
            setRenameError('Renaming attachment failed');
            logger.error('Renaming workbook attachment failed', { workbookId, error: stringifyError(e) }, LOG_CTX);
        });
    }, [runtime, workbookScripts, draftRenameRef, logger, workbookId]);
    if (attachments.length === 0) return null;

    const cards = (
        <div className={props.column ? styles.column_cards : styles.row_cards}>
            {attachments.map(attachment => (
                <WorkbookDataCard key={`${workbookId}/${attachment.fileName}`} workbookId={workbookId}
                    attachment={attachment} conn={props.connection} storageReader={storageReader}
                    onRemove={async () => { await runtime?.detachFile(workbookId, attachment.fileName); }}
                    onMention={props.onMention}
                    onRename={name => rename(attachment.fileName, name)}
                    collides={colliding.includes(attachment.fileName)} />
            ))}
        </div>
    );
    const error = renameError ?? props.error ?? null;
    return (
        <StageSection
            label="Attachments"
            testId={props.column ? 'console-attachments' : 'workbook-attachments'}
            className={props.column ? styles.column : undefined}
        >
            {props.column ? cards : (
                <div className={styles.row_section}>
                    <div className={styles.row_drawer}>{cards}</div>
                </div>
            )}
            {error != null && <div className={props.column ? styles.column_error : styles.row_error} role="alert">{error}</div>}
        </StageSection>
    );
}
