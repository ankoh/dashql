import * as React from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import symbols from '@akohn/dashql-svg-symbols';

import * as ActionList from '@akohn/dashql-react/components/action_list';
import { AnchoredOverlay } from '@akohn/dashql-react/components/anchored_overlay';
import { Button, ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { NameInput } from '@akohn/dashql-react/components/name_input';
import { PanelResizeHandle } from '@akohn/dashql-react/components/panel_resize_handle';
import { IndicatorStatus, StatusIndicator } from '@akohn/dashql-react/components/status_indicator';
import { AlertIcon, PlusIcon, SymbolIcon, SyncIcon } from '@akohn/dashql-react/components/symbol_icon';
import { AnchorAlignment, AnchorSide } from '@akohn/dashql-react/dom/anchored_position';
import { classNames } from '@akohn/dashql-react/dom/classnames';
import { COMPACT_WIDTH_QUERY, useMediaQuery } from '@akohn/dashql-react/dom/media_query';
import { useConnectionList, useConnections, useRuntime } from '@akohn/dashql-react/hooks';
import { createAttachedConnectionParamsForConnector, newConnectionFromParams } from '@akohn/dashql/platform/connections/connection_params';
import { ConnectionHealth, connectorInfoOf, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { CONNECTOR_INFOS, type ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import * as actionMenuStyles from '../../app/action_menu.module.css';
import { Breadcrumbs } from '../../app/breadcrumbs.js';
import { connectionIdFromPathname, connectionsPath, relationFromSearch, useShowConnections } from '../../app/router.js';
import { useConnectionLabeler } from '../../workbook/connections/connection_labels.js';
import { WorkbenchToggle } from '../../workbook/navigation/workbench_toggle.js';
import { useWorkbenchHidden } from '../../workbook/navigation/workbench_hidden.js';
import { WorkbookBarSeparator } from '../../workbook/workbook_bar_separator.js';
import { renderWorkbookName } from '../../workbook/workbook_name.js';
import { ATTACHABLE_CONNECTORS } from '../attached_connection.js';
import { catalogTableCount, relationKey } from '../connection_catalog.js';
import { listedConnections } from '../connection_label.js';
import { ConnectionList } from '../connection_list.js';
import { useConnectionActions } from '../connection_actions.js';
import { ConnectionActionMenu, type ConnectionActions } from '../connection_action_menu.js';
import { ConnectionSettingsOverlay } from '../connection_settings_overlay.js';
import { connectionErrorText, connectionStatusText, getConnectionHealthIndicator } from '../connection_status.js';
import { CONNECTOR_ICON_STYLE, useConnectorIcon } from '../connector_icon.js';
import { CatalogPane } from './catalog_pane.js';
import { ConnectionDetails, type ConnectionDetail } from './connection_details.js';
import { RelationPane } from './relation_pane.js';
import { RelationPreview } from './relation_preview.js';
import * as styles from './connections_page.module.css';

const SettingsIcon = SymbolIcon('settings_16');

/// The width of the list in pixels, the handle next to it resizes it. The list is narrower than the one of the
/// workbooks, it has only names.
const LIST_DEFAULT_WIDTH = 220;
const LIST_MIN_WIDTH = 200;
const LIST_MAX_WIDTH = 560;

type OpenSettings = (connectionId: string, anchor: HTMLButtonElement) => void;

/// The connections of the app (docs/wip/workbook_connections.md): the list, next to it the connection of the path with
/// its catalog, and the relation of the query. A compact window shows one of the three, the breadcrumbs lead back up.
/// The page belongs to no workbook, `workbookId` is the one that the other pages go back to.
export function ConnectionsPage(props: { workbookId: string }): React.ReactElement {
    const runtime = useRuntime();
    const location = useLocation();
    const navigate = useNavigate();
    const showConnections = useShowConnections();
    const connections = useConnections();
    const connectionList = useConnectionList();
    const labelOf = useConnectionLabeler();
    const [listWidth, setListWidth] = React.useState(LIST_DEFAULT_WIDTH);
    const [listHidden] = useWorkbenchHidden(props.workbookId);

    const [settingsConnectionId, setSettingsConnectionId] = React.useState<string | null>(null);
    const settingsAnchorRef = React.useRef<HTMLButtonElement>(null);
    const openSettings = React.useCallback<OpenSettings>((connectionId, anchor) => {
        settingsAnchorRef.current = anchor;
        setSettingsConnectionId(connectionId);
    }, []);
    const actions = useConnectionActions();

    const listed = React.useMemo(
        () => listedConnections(connections, connectionList, []),
        [connections, connectionList],
    );
    const connectionId = connectionIdFromPathname(location.pathname);
    const connection = connectionId == null ? null : connections.get(connectionId) ?? null;
    // A connection that is gone, e.g. deleted, leaves the list
    const gone = connectionId != null && connection == null;
    const leaveGone = React.useEffectEvent(() => {
        if (gone) navigate(connectionsPath(), { replace: true, state: location.state });
    });
    React.useEffect(() => leaveGone(), [gone]);

    const relation = relationFromSearch(location.search);
    const level = connection == null ? 'list' : relation == null ? 'connection' : 'relation';
    return (
        <div
            className={classNames(styles.page, listHidden && styles.page_list_hidden)}
            style={{ '--connection_list_width': `${listWidth}px` } as React.CSSProperties}
            data-level={level}
            data-testid="connections-page"
        >
            <aside className={styles.list_pane}>
                <header className={styles.list_header}>
                    <h1 className={styles.list_title}>Connections</h1>
                    <CreateConnectionButton
                        onCreated={(created, anchor) => {
                            showConnections(created);
                            openSettings(created, anchor);
                        }}
                    />
                </header>
                <ConnectionList
                    connections={listed}
                    labelOf={labelOf}
                    tableCountOf={id => tableCountOf(runtime, id)}
                    selectedId={connectionId}
                    onSelect={showConnections}
                />
            </aside>
            <PanelResizeHandle
                className={styles.list_separator}
                size={listWidth}
                minSize={LIST_MIN_WIDTH}
                maxSize={LIST_MAX_WIDTH}
                onResize={setListWidth}
                label="Resize the list of the connections"
            />
            <main className={styles.main_pane}>
                {connection != null
                    ? <ConnectionView
                        key={connection.connectionId}
                        workbookId={props.workbookId}
                        connection={connection}
                        actions={actions}
                        openSettings={openSettings}
                    />
                    : <>
                        <header className={styles.bar} data-electron-drag-region>
                            <WorkbenchToggle workbookId={props.workbookId} subject="connections" />
                        </header>
                        <div className={styles.stage}><p className={styles.notice}>Select a connection</p></div>
                    </>}
            </main>
            <ConnectionSettingsOverlay
                connectionId={settingsConnectionId}
                isOpen={settingsConnectionId != null}
                onClose={() => setSettingsConnectionId(null)}
                anchorRef={settingsAnchorRef}
                side={AnchorSide.OutsideBottom}
                renderWorkbookName={renderWorkbookName}
            />
        </div>
    );
}

/// The number of tables of the catalog of a connection. The flat catalog is cached until the catalog changes.
function tableCountOf(runtime: ReturnType<typeof useRuntime>, connectionId: string): number {
    const catalog = runtime.catalog(connectionId)?.flatten();
    return catalog == null ? 0 : catalogTableCount(catalog.read());
}

/// Creates a connection of the connector that the user picks. It belongs to no workbook until a script runs on it.
function CreateConnectionButton(props: { onCreated: (connectionId: string, anchor: HTMLButtonElement) => void }): React.ReactElement {
    const runtime = useRuntime();
    const connectorIcon = useConnectorIcon();
    const [open, setOpen] = React.useState(false);
    const buttonRef = React.useRef<HTMLButtonElement>(null);
    const create = (connector: ConnectorType) => {
        setOpen(false);
        const params = createAttachedConnectionParamsForConnector(runtime.core, CONNECTOR_INFOS[connector]);
        const connection = runtime.createConnection(newConnectionFromParams(params, { active: true }));
        props.onCreated(connection.connectionId, buttonRef.current!);
    };
    return (
        <AnchoredOverlay
            open={open}
            onOpen={() => setOpen(true)}
            onClose={() => setOpen(false)}
            anchorRef={buttonRef}
            returnFocusRef={buttonRef}
            side={AnchorSide.OutsideBottom}
            align={AnchorAlignment.End}
            renderAnchor={anchorProps => (
                <IconButton {...anchorProps} ref={buttonRef} size={ButtonSize.Small} variant={ButtonVariant.Invisible} aria-label="Create connection">
                    <PlusIcon size={16} />
                </IconButton>
            )}
        >
            <div className={actionMenuStyles.menu} role="dialog" aria-label="Choose connection connector">
                <ActionList.List aria-label="Connection connector">
                    {ATTACHABLE_CONNECTORS.map(connector => (
                        <ActionList.ListItem key={connector} onClick={() => create(connector)}>
                            <ActionList.Leading>
                                <svg width="16px" height="16px" aria-hidden="true">
                                    <use xlinkHref={`${symbols}#${connectorIcon(CONNECTOR_INFOS[connector])}`} style={CONNECTOR_ICON_STYLE} />
                                </svg>
                            </ActionList.Leading>
                            <ActionList.ItemText>{CONNECTOR_INFOS[connector].names.displayShort}</ActionList.ItemText>
                        </ActionList.ListItem>
                    ))}
                </ActionList.List>
            </div>
        </AnchoredOverlay>
    );
}

interface ConnectionViewProps {
    workbookId: string;
    connection: ConnectionState;
    actions: ConnectionActions;
    openSettings: OpenSettings;
}

/// A connection: the bar with its name and commands, its details, and its catalog next to the relation that the URL names
function ConnectionView({ workbookId, connection, actions, openSettings }: ConnectionViewProps): React.ReactElement {
    const runtime = useRuntime();
    const location = useLocation();
    const showConnections = useShowConnections();
    const labelOf = useConnectionLabeler();
    const connectorIcon = useConnectorIcon();
    const compact = useMediaQuery(COMPACT_WIDTH_QUERY);
    const { connectionId, connectionHealth, catalogUpdates } = connection;
    const online = connectionHealth === ConnectionHealth.ONLINE;
    const label = labelOf(connection);
    const { workbookCount, blockingWorkbookCount, fallback } = actions.describeUsage(connectionId);
    const [renaming, setRenaming] = React.useState(false);

    // The catalog caches its flat form until its version changes, the identity tells that the catalog changed
    const nativeCatalog = runtime.catalog(connectionId);
    const catalog = nativeCatalog?.flatten() ?? null;
    const [filter, setFilter] = React.useState('');
    const deferredFilter = React.useDeferredValue(filter.trim());
    const shownCatalog = React.useMemo(
        () => catalog == null || deferredFilter === '' ? catalog : nativeCatalog!.flattenMatching(deferredFilter),
        // The flat catalog changes with the contents of the native one
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [catalog, deferredFilter],
    );
    const tableCount = React.useMemo(() => catalog == null ? 0 : catalogTableCount(catalog.read()), [catalog]);

    // Memoized on the names, the rows of the tree depend on them
    const { search } = location;
    const relation = React.useMemo(() => relationFromSearch(search), [search]);
    const description = React.useMemo(
        () => relation == null ? null : runtime.describeRelation(connectionId, relation.database, relation.schema, relation.table),
        // The flat catalog tells that the relation may have changed
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [runtime, connectionId, relation, catalog],
    );

    // The logo in the bar tells the connector
    const details: ConnectionDetail[] = [
        {
            label: 'Status',
            value: connectionStatusText(connection),
            status: getConnectionHealthIndicator(connectionHealth),
        },
        { label: 'Protocol', value: label.detail },
        { label: 'Endpoint', value: connection.embedded ? 'In this window' : connection.location },
        { label: 'User', value: connection.user },
        { label: 'Tables', value: tableCount.toLocaleString() },
        { label: 'Used by', value: `${workbookCount} ${workbookCount === 1 ? 'workbook' : 'workbooks'}` },
    ];
    const failure = connectionHealth === ConnectionHealth.FAILED ? connectionErrorText(connection) : null;
    const refreshing = catalogUpdates.refreshRunning;
    const refreshVisual = refreshing ? <StatusIndicator status={IndicatorStatus.Running} width="16px" height="16px" />
        : catalogUpdates.outOfDate ? <AlertIcon size={16} /> : <SyncIcon size={16} />;
    const ancestors = [{ label: 'Connections', onClick: () => showConnections(null) }];
    if (relation != null) ancestors.push({ label: label.name, onClick: () => showConnections(connectionId) });
    const nameInput = renaming && (
        <NameInput
            autoSelect
            className={styles.name_input}
            name={connection.name ?? null}
            onCommit={name => {
                setRenaming(false);
                actions.rename(connectionId, name);
            }}
            onCancel={() => setRenaming(false)}
            ariaLabel="Connection name"
            placeholder={label.connector}
        />
    );
    return (
        <>
            <header className={styles.bar} data-electron-drag-region>
                {compact ? nameInput || <Breadcrumbs ancestors={ancestors} current={relation?.table ?? label.name} /> : <>
                    <WorkbenchToggle workbookId={workbookId} subject="connections" />
                    <WorkbookBarSeparator />
                    <svg className={styles.logo} width="16" height="16" aria-hidden="true">
                        <use xlinkHref={`${symbols}#${connectorIcon(connectorInfoOf(connection))}`} style={CONNECTOR_ICON_STYLE} />
                    </svg>
                    {nameInput || <h1 className={styles.title} onDoubleClick={() => setRenaming(true)}>{label.name}</h1>}
                </>}
                <div className={styles.actions}>
                    <Button
                        className={styles.action}
                        variant={ButtonVariant.Invisible}
                        size={ButtonSize.Small}
                        leadingVisual={refreshVisual}
                        disabled={!connection.canRefresh}
                        aria-busy={refreshing}
                        aria-label="Refresh"
                        title={catalogUpdates.outOfDate ? 'The catalog may be out of date. Refresh it.' : undefined}
                        data-testid="connection-refresh"
                        onClick={() => runtime.refreshCatalog(connectionId, true)}
                    >
                        <span className={styles.action_label}>Refresh</span>
                    </Button>
                    <Button
                        className={styles.action}
                        variant={ButtonVariant.Invisible}
                        size={ButtonSize.Small}
                        leadingVisual={SettingsIcon}
                        aria-label="Settings"
                        data-testid="connection-settings"
                        onClick={event => openSettings(connectionId, event.currentTarget)}
                    >
                        <span className={styles.action_label}>Settings</span>
                    </Button>
                    <ConnectionActionMenu
                        database={connection}
                        label={label.text}
                        actions={actions}
                        onRename={() => setRenaming(true)}
                        labelOf={labelOf}
                        workbookCount={blockingWorkbookCount}
                        fallback={fallback}
                    />
                </div>
            </header>
            <div className={styles.stage}>
                <ConnectionDetails details={details} />
                {failure != null && <p className={styles.failure} role="alert" data-testid="connection-failure">{failure}</p>}
                {shownCatalog != null && <CatalogPane
                    catalog={shownCatalog}
                    tableCount={tableCount}
                    filter={filter}
                    onFilter={setFilter}
                    selected={relation}
                    onSelect={selected => showConnections(connectionId, selected)}
                    empty={refreshing ? 'Reading the catalog' : online ? 'The catalog has no tables' : connectionHealth === ConnectionHealth.CONNECTING ? 'Connecting' : <>
                        <p>Connect to read the catalog</p>
                        <Button onClick={event => openSettings(connectionId, event.currentTarget)}>Connect</Button>
                    </>}
                />}
                {relation == null && tableCount > 0 && <p className={styles.relation_empty}>Select a table to see its columns</p>}
                {relation != null && (description != null
                    ? <RelationPane
                        relation={description}
                        preview={<RelationPreview
                            key={relationKey(relation)}
                            connection={connection}
                            relation={description}
                            onConnect={anchor => openSettings(connectionId, anchor)}
                        />}
                    />
                    : <section className={classNames(styles.pane, styles.relation_pane)}>
                        <p className={styles.notice}>The catalog has no table {relation.table}</p>
                    </section>)}
            </div>
        </>
    );
}
