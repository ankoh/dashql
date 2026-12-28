import * as React from 'react';

import * as ActionList from '@akohn/dashql-react/components/action_list';
import { AnchorAlignment, AnchorSide } from '@akohn/dashql-react/dom/anchored_position';
import { AnchoredOverlay } from '@akohn/dashql-react/components/anchored_overlay';
import { ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { LinkIcon, PencilIcon, SymbolIcon, TrashIcon } from '@akohn/dashql-react/components/symbol_icon';
import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import type { ConnectionLabelParts } from './connection_label.js';
import { ConnectionURLShareOverlay } from './connection_url_share_overlay.js';
import type { ConnectionReplaceCandidates } from './connection_replace.js';
import { ConnectionReplacePicker } from './connection_replace_picker.js';
import * as actionMenuStyles from '../app/action_menu.module.css';

const MoreIcon = SymbolIcon('kebab_horizontal');
const MergeIcon = SymbolIcon('git_merge_16');
const ReplaceIcon = SymbolIcon('arrow_right_16');

const defaultConnectionLabelOf = (database: ConnectionState) => database.label;

/// The commands on a connection, with what the page knows about it
export interface ConnectionActions {
    /// How workbooks use a connection
    describeUsage: (connectionId: string) => ConnectionUsage;
    /// Rename a connection, a blank name restores the default label
    rename: (connectionId: string, name: string) => void;
    /// Delete a connection that no workbook uses
    delete: (connectionId: string) => void;
    /// The number of connections that can be merged into a connection
    mergeCandidateCount: (connectionId: string) => number;
    /// Merge other connections into a connection
    merge: (connectionId: string) => void;
    /// What keeps a connection from being replaced, null if it can be replaced
    replaceBlocker: (connectionId: string) => string | null;
    /// The connections that can replace a connection
    replaceCandidates: (connectionId: string) => ConnectionReplaceCandidates;
    /// Replace a connection with another one in every workbook
    replace: (connectionId: string, targetId: string) => void;
}

/// How workbooks use a connection
export interface ConnectionUsage {
    /// The number of workbooks that use the connection
    workbookCount: number;
    /// The number of workbooks that keep the connection from being deleted.
    /// A workbook whose new scripts merely default to the connection lets go of it.
    blockingWorkbookCount: number;
    /// Do the workbooks fall back to the connection? It is never deleted.
    fallback: boolean;
}

interface ConnectionActionMenuProps {
    database: ConnectionState;
    label: string;
    /// The commands on the connections
    actions: ConnectionActions;
    /// Edit the name of the connection
    onRename: () => void;
    /// Label a connection of the replace picker
    labelOf?: (database: ConnectionState) => ConnectionLabelParts;
    /// The number of workbooks that keep the connection from being deleted
    workbookCount?: number;
    /// Do the workbooks fall back to the connection? It is never deleted.
    fallback?: boolean;
}

/// The menu of a connection at the end of its bar. The refresh and the settings are buttons next to it.
export function ConnectionActionMenu({ database, label, actions, onRename, labelOf = defaultConnectionLabelOf, workbookCount = 0, fallback = false }: ConnectionActionMenuProps): React.ReactElement {
    const [open, setOpen] = React.useState(false);
    // The menu turns into the picker of the connection that replaces this one
    const [replacing, setReplacing] = React.useState<ConnectionReplaceCandidates | null>(null);
    const close = React.useCallback(() => {
        setOpen(false);
        setReplacing(null);
    }, []);
    const connectionId = database.connectionId;
    // Read while the menu is open
    const replaceBlocker = open ? actions.replaceBlocker(connectionId) : null;
    const mergeCandidateCount = open ? actions.mergeCandidateCount(connectionId) : 0;
    const [shareOpen, setShareOpen] = React.useState(false);
    // The embedded Hyper is local to the app, a link to it would open an empty workbook on the embedded Hyper of the recipient
    const canShare = !database.embedded;
    const triggerRef = React.useRef<HTMLButtonElement>(null);

    return (
        <AnchoredOverlay
            open={open}
            onOpen={() => setOpen(true)}
            onClose={close}
            // The picker is taller than the actions, the overlay is placed again when it shows
            positionRevision={replacing == null ? 0 : 1}
            anchorRef={triggerRef}
            returnFocusRef={triggerRef}
            side={AnchorSide.OutsideBottom}
            align={AnchorAlignment.End}
            anchorOffset={4}
            renderAnchor={(anchorProps) => (
                <IconButton
                    {...anchorProps}
                    ref={triggerRef}
                    size={ButtonSize.Small}
                    variant={ButtonVariant.Invisible}
                    data-testid="connection-menu"
                    aria-label={`More actions for ${label}`}
                >
                    <MoreIcon size={16} />
                </IconButton>
            )}
        >
            {replacing != null ? (
                <ConnectionReplacePicker
                    source={database}
                    candidates={replacing}
                    labelOf={labelOf}
                    onCancel={() => setReplacing(null)}
                    onConfirm={targetId => {
                        close();
                        actions.replace(connectionId, targetId);
                    }}
                />
            ) : <div className={actionMenuStyles.menu} role="dialog" aria-label={`Actions for ${label}`}>
                <ActionList.List aria-label={`Actions for ${label}`}>
                    <ActionList.ListItem data-testid="connection-menu-item" data-action="rename" onClick={() => {
                        setOpen(false);
                        onRename();
                    }}>
                        <ActionList.Leading><PencilIcon size={16} /></ActionList.Leading>
                        <ActionList.ItemText>Rename</ActionList.ItemText>
                    </ActionList.ListItem>
                    {/* The list takes elements only, the fragment wraps the optional item */}
                    <>{canShare && (
                        <ActionList.ListItem data-testid="connection-menu-item" data-action="share-url" onClick={(event) => {
                            event.stopPropagation();
                            setShareOpen(value => !value);
                        }}>
                            <ActionList.Leading><LinkIcon size={16} /></ActionList.Leading>
                            <ActionList.ItemText>
                                Share as URL
                                <ConnectionURLShareOverlay database={database} isOpen={shareOpen} setIsOpen={setShareOpen} />
                            </ActionList.ItemText>
                        </ActionList.ListItem>
                    )}</>
                    {/* The list takes elements only, the fragments wrap the optional items */}
                    <>{mergeCandidateCount > 0 && (
                        <ActionList.ListItem data-testid="connection-menu-item" data-action="merge" onClick={() => {
                            setOpen(false);
                            actions.merge(connectionId);
                        }}>
                            <ActionList.Leading><MergeIcon size={16} /></ActionList.Leading>
                            <ActionList.ItemText>
                                <ActionList.ItemTextTitle>Merge…</ActionList.ItemTextTitle>
                                <ActionList.ItemTextDescription>{`${mergeCandidateCount} ${mergeCandidateCount === 1 ? 'duplicate' : 'duplicates'}`}</ActionList.ItemTextDescription>
                            </ActionList.ItemText>
                        </ActionList.ListItem>
                    )}</>
                    <ActionList.ListItem
                        data-testid="connection-menu-item"
                        data-action="replace"
                        disabled={replaceBlocker != null}
                        title={replaceBlocker ?? undefined}
                        onClick={(event) => {
                            // The menu stays open, it shows the picker
                            event.stopPropagation();
                            setReplacing(actions.replaceCandidates(connectionId));
                        }}
                    >
                        <ActionList.Leading><ReplaceIcon size={16} /></ActionList.Leading>
                        <ActionList.ItemText>
                            <ActionList.ItemTextTitle>Replace with</ActionList.ItemTextTitle>
                            {replaceBlocker != null
                                ? <ActionList.ItemTextDescription>{replaceBlocker}</ActionList.ItemTextDescription>
                                : <></>}
                        </ActionList.ItemText>
                    </ActionList.ListItem>
                    <>{!fallback && (
                        <ActionList.ListItem
                            className={actionMenuStyles.delete_action}
                            data-testid="connection-menu-item"
                            data-action="delete"
                            disabled={workbookCount > 0}
                            title={workbookCount > 0 ? `Used by ${workbookCount} ${workbookCount === 1 ? 'workbook' : 'workbooks'}` : undefined}
                            onClick={() => {
                                setOpen(false);
                                actions.delete(connectionId);
                            }}
                        >
                            <ActionList.Leading><TrashIcon size={16} /></ActionList.Leading>
                            <ActionList.ItemText>
                                <ActionList.ItemTextTitle>Delete</ActionList.ItemTextTitle>
                                {workbookCount > 0
                                    ? <ActionList.ItemTextDescription>{`Used by ${workbookCount} ${workbookCount === 1 ? 'workbook' : 'workbooks'}`}</ActionList.ItemTextDescription>
                                    : <></>}
                            </ActionList.ItemText>
                        </ActionList.ListItem>
                    )}</>
                </ActionList.List>
            </div>}
        </AnchoredOverlay>
    );
}
