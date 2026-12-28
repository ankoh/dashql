import * as React from 'react';
import symbols from '@akohn/dashql-svg-symbols';

import * as ActionList from '@akohn/dashql-react/components/action_list';
import { AnchorAlignment, AnchorSide } from '@akohn/dashql-react/dom/anchored_position';
import { AnchoredOverlay } from '@akohn/dashql-react/components/anchored_overlay';
import { ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { IndicatorStatus, StatusIndicator } from '@akohn/dashql-react/components/status_indicator';
import { NameInput } from '@akohn/dashql-react/components/name_input';
import { type RowContextMenu, useRowContextMenu, useRowContextMenuOpener } from '@akohn/dashql-react/dom/row_context_menu';
import { LinkIcon, PencilIcon, SymbolIcon, SyncIcon, TrashIcon } from '@akohn/dashql-react/components/symbol_icon';
import { classNames } from '@akohn/dashql-react/dom/classnames';
import { ConnectionHealth, connectorInfoOf, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { CONNECTION_HEALTH_NAMES, ConnectionHealthIcon } from './connection_status.js';
import type { ConnectionLabelParts } from './connection_label.js';
import { ConnectionLabelView } from './connection_label_view.js';
import { ConnectionURLShareOverlay } from './connection_url_share_overlay.js';
import type { ConnectionReplaceCandidates } from './connection_replace.js';
import { ConnectionReplacePicker } from './connection_replace_picker.js';
import * as styles from './connection_list.module.css';
import * as actionMenuStyles from '../app/action_menu.module.css';
import { CONNECTOR_ICON_STYLE, useConnectorIcon } from './connector_icon.js';

const MoreIcon = SymbolIcon('kebab_horizontal');
const SettingsIcon = SymbolIcon('settings_16');
const MergeIcon = SymbolIcon('git_merge_16');
const ReplaceIcon = SymbolIcon('arrow_right_16');

const defaultConnectionLabelOf = (database: ConnectionState) => database.label;

interface ConnectionRenameInputProps {
    /// The renamed connection
    database: ConnectionState;
    /// The placeholder while the connection has no name
    placeholder: string;
    /// Commit the name, blank input means no name
    onCommit: (name: string) => void;
    /// Abandon the rename
    onCancel: () => void;
}

/// The name of a connection as an input, focused and selected when it appears
const ConnectionRenameInput: React.FC<ConnectionRenameInputProps> = ({ database, placeholder, onCommit, onCancel }) => {
    return (
        <NameInput
            autoSelect
            className={styles.connection_rename_input}
            name={database.name ?? null}
            onCommit={onCommit}
            onCancel={onCancel}
            ariaLabel="Connection name"
            placeholder={placeholder}
        />
    );
};

/// The commands of the parent on the connections of the list, with what the parent knows about a connection
export interface ConnectionListActions {
    /// How workbooks use a connection
    describeUsage: (connectionId: string) => ConnectionUsage;
    /// Open the settings of a connection
    openSettings: (connectionId: string, anchor: HTMLButtonElement) => void;
    /// Rename a connection, a blank name restores the default label
    rename: (connectionId: string, name: string) => void;
    /// Refresh the whole catalog of a connection
    refreshCatalog: (connectionId: string) => void;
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

interface ConnectionRowMenuProps {
    database: ConnectionState;
    label: string;
    /// The commands on the connections
    actions: ConnectionListActions;
    /// Edit the name of the connection in its row
    onRename: () => void;
    /// Label a connection of the replace picker
    labelOf?: (database: ConnectionState) => ConnectionLabelParts;
    /// The number of workbooks that keep the connection from being deleted
    workbookCount?: number;
    /// Do the workbooks fall back to the connection? It is never deleted.
    fallback?: boolean;
    /// The right click of the row that opens the menu
    contextMenu?: RowContextMenu;
}

export const ConnectionRowMenu: React.FC<ConnectionRowMenuProps> = ({ database, label, actions, onRename, labelOf = defaultConnectionLabelOf, workbookCount = 0, fallback = false, contextMenu }) => {
    const [open, setOpen] = React.useState(false);
    useRowContextMenuOpener(contextMenu, () => setOpen(true));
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
    const isRefreshing = database.catalogUpdates.refreshRunning;
    const canRefresh = database.canRefresh;

    return (
        <AnchoredOverlay
            open={open}
            onOpen={() => setOpen(true)}
            onClose={close}
            // The picker is taller than the actions, the overlay is placed again when it shows
            positionRevision={replacing == null ? 0 : 1}
            anchorRef={triggerRef}
            returnFocusRef={triggerRef}
            side={AnchorSide.OutsideRight}
            align={AnchorAlignment.Start}
            anchorOffset={4}
            renderAnchor={(anchorProps) => (
                <IconButton
                    {...anchorProps}
                    ref={triggerRef}
                    size={ButtonSize.Small}
                    variant={ButtonVariant.Invisible}
                    className={styles.database_menu_button}
                    data-testid="connection-row-menu"
                    aria-label={`More actions for ${label}`}
                    onClick={(event) => {
                        event.stopPropagation();
                        anchorProps.onClick?.(event);
                    }}
                >
                    <MoreIcon size={14} />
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
                    <ActionList.ListItem data-testid="connection-menu-item" data-action="settings" onClick={() => {
                        const anchor = triggerRef.current;
                        setOpen(false);
                        if (anchor != null) actions.openSettings(connectionId, anchor);
                    }}>
                        <ActionList.Leading><SettingsIcon size={16} /></ActionList.Leading>
                        <ActionList.ItemText>Settings</ActionList.ItemText>
                    </ActionList.ListItem>
                    <ActionList.ListItem
                        data-testid="connection-menu-item"
                        data-action="refresh"
                        disabled={!canRefresh}
                        aria-busy={isRefreshing}
                        onClick={() => {
                            setOpen(false);
                            actions.refreshCatalog(connectionId);
                        }}
                    >
                        <ActionList.Leading>
                            {isRefreshing
                                ? <StatusIndicator status={IndicatorStatus.Running} width="16px" height="16px" />
                                : <SyncIcon size={16} />}
                        </ActionList.Leading>
                        <ActionList.ItemText>Refresh</ActionList.ItemText>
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
};

/// The facts of a connection in one line, e.g. `https://trino · ada · 412 tables`
export function connectionFacts(connection: Pick<ConnectionState, 'embedded' | 'location' | 'user'>, tableCount: number): string[] {
    return [
        connection.embedded ? 'In this window' : connection.location,
        connection.user,
        tableCount > 0 ? `${tableCount.toLocaleString()} ${tableCount === 1 ? 'table' : 'tables'}` : null,
    ].filter(fact => fact != null);
}

interface ConnectionListProps {
    connections: readonly ConnectionState[];
    actions: ConnectionListActions;
    labelOf: (database: ConnectionState) => ConnectionLabelParts;
    /// The tables of the catalog of a connection
    tableCountOf: (connectionId: string) => number;
    /// The connection that shows next to the list
    selectedId: string | null;
    onSelect: (connectionId: string) => void;
}

/// The connections of the app, one row each: a click shows the connection, the menu of the row changes it. A compact
/// window shows the facts of a connection below its name.
export function ConnectionList(props: ConnectionListProps): React.ReactElement {
    const [renamingId, setRenamingId] = React.useState<string | null>(null);
    return (
        <ul className={styles.list} aria-label="Connections">
            {props.connections.map(connection => (
                <ConnectionRow
                    key={connection.connectionId}
                    {...props}
                    connection={connection}
                    renaming={renamingId === connection.connectionId}
                    setRenamingId={setRenamingId}
                />
            ))}
        </ul>
    );
}

interface ConnectionRowProps extends Omit<ConnectionListProps, 'connections'> {
    connection: ConnectionState;
    renaming: boolean;
    /// Start renaming a connection or stop it
    setRenamingId: (connectionId: string | null) => void;
}

function ConnectionRow(props: ConnectionRowProps): React.ReactElement {
    const { connection, actions, setRenamingId } = props;
    const { connectionId, connectionHealth } = connection;
    const connectorIcon = useConnectorIcon();
    const contextMenu = useRowContextMenu();
    const labelParts = props.labelOf(connection);
    const usage = actions.describeUsage(connectionId);
    const selected = props.selectedId === connectionId;
    const health = CONNECTION_HEALTH_NAMES[connectionHealth];
    const facts = connectionFacts(connection, props.tableCountOf(connectionId));
    if (connectionHealth !== ConnectionHealth.ONLINE) facts.unshift(health);
    const startRename = () => setRenamingId(connectionId);
    const icon = (
        <svg className={styles.logo} width="14" height="14" aria-hidden="true">
            <use xlinkHref={`${symbols}#${connectorIcon(connectorInfoOf(connection))}`} style={CONNECTOR_ICON_STYLE} />
        </svg>
    );
    return (
        <li
            className={classNames(styles.row, selected && styles.row_selected)}
            data-connection-id={connectionId}
            onContextMenu={contextMenu.onContextMenu}
        >
            {props.renaming ? (
                <div className={styles.main}>
                    {icon}
                    <ConnectionRenameInput
                        database={connection}
                        placeholder={labelParts.connector}
                        onCommit={name => {
                            setRenamingId(null);
                            actions.rename(connectionId, name);
                        }}
                        onCancel={() => setRenamingId(null)}
                    />
                </div>
            ) : (
                <button
                    type="button"
                    className={styles.main}
                    data-testid="connection-row"
                    aria-current={selected ? 'page' : undefined}
                    aria-label={`${labelParts.text}: ${health}`}
                    onClick={() => props.onSelect(connectionId)}
                    onDoubleClick={startRename}
                >
                    {icon}
                    <span className={styles.texts}>
                        <ConnectionLabelView parts={labelParts} inline />
                        <span className={styles.facts}>{facts.join(' · ')}</span>
                    </span>
                    <ConnectionHealthIcon health={connectionHealth} size={14} testId="connection-health-dot" />
                </button>
            )}
            <ConnectionRowMenu
                database={connection}
                label={labelParts.text}
                actions={actions}
                contextMenu={contextMenu}
                onRename={startRename}
                labelOf={props.labelOf}
                workbookCount={usage.blockingWorkbookCount}
                fallback={usage.fallback}
            />
        </li>
    );
}
