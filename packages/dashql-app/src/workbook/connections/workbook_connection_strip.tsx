import * as React from 'react';
import symbols from '@akohn/dashql-svg-symbols';

import { AnchorSide } from '@akohn/dashql-react/dom/anchored_position';
import { ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { ChevronRightIcon, LockIcon } from '@akohn/dashql-react/components/symbol_icon';
import { IndicatorStatus, StatusIndicator } from '@akohn/dashql-react/components/status_indicator';
import { useConnectionViews, useWorkbook } from '@akohn/dashql-react/hooks';
import { ConnectionHealth, connectorInfoOf, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { scriptConnectionIds } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { CONNECTION_HEALTH_COLORS, CONNECTION_HEALTH_NAMES } from '../../connections/connection_status.js';
import { ConnectionSettingsOverlay } from '../../connections/connection_settings_overlay.js';
import { CONNECTOR_ICON_STYLE, useConnectorIcon } from '../../connections/connector_icon.js';
import { StageSection } from '../stage_section.js';
import { useWorkbookReadOnly } from '../workbook_read_only.js';
import { useConnectionLabeler } from './connection_labels.js';
import { WorkbookConnectionAttentionContext } from './workbook_connection_attention.js';
import { WorkbookConnectionOverviewContext } from './workbook_connection_overview.js';

import * as styles from './workbook_connection_strip.module.css';

export interface WorkbookConnectionRowsDependencies {
    ConnectionSettingsOverlay: typeof ConnectionSettingsOverlay;
}

const DEFAULT_DEPENDENCIES: WorkbookConnectionRowsDependencies = {
    ConnectionSettingsOverlay,
};

interface RowsProps {
    /// The connections that the scripts of the workbook run on
    connections: readonly ConnectionState[];
    /// The workbook asks for attention to its connections, e.g. when a blocked run button is hovered
    attention: boolean;
    /// Open the overview of a connection, without it the rows have no button for it
    onOpenOverview?: ((connectionId: string) => void) | null;
    dependencies?: WorkbookConnectionRowsDependencies;
}

/// The connections of a workbook, a small card each: the logo of the connector and the name, the health at the right
/// like the rows of the connection tree.
///
/// A card opens the settings of its connection, where it connects, nothing connects by itself. A read-only workbook, a preview of a
/// published workbook, runs only on the embedded Hyper: its other connections are greyed with a lock and open nothing,
/// the import maps them.
export function WorkbookConnectionRows(props: RowsProps): React.ReactElement | null {
    const connectorIcon = useConnectorIcon();
    const dependencies = props.dependencies ?? DEFAULT_DEPENDENCIES;
    const labeler = useConnectionLabeler();
    const readOnly = useWorkbookReadOnly();
    const [settingsConnectionId, setSettingsConnectionId] = React.useState<string | null>(null);
    const anchorRef = React.useRef<HTMLElement | null>(null);
    if (props.connections.length === 0) return null;
    return (
        <ul className={styles.rows} aria-label="Connections of the workbook" data-testid="workbook-connections">
            {props.connections.map(connection => {
                const health = connection.connectionHealth;
                const locked = readOnly && !connection.embedded;
                const name = labeler(connection).text;
                const status = locked ? 'Locked until the workbook is imported' : CONNECTION_HEALTH_NAMES[health];
                const openSettings = (event: React.MouseEvent<HTMLElement>) => {
                    if (locked) return;
                    anchorRef.current = event.currentTarget.closest('li');
                    setSettingsConnectionId(connection.connectionId);
                };
                return (
                    <li
                        key={connection.connectionId}
                        className={styles.row}
                        data-testid="workbook-connection"
                        data-health={ConnectionHealth[health]}
                        data-locked={locked ? '' : undefined}
                        data-attention={props.attention && !locked && health !== ConnectionHealth.ONLINE ? '' : undefined}
                    >
                        <button
                            type="button"
                            className={styles.main}
                            aria-label={`${name}: ${status}`}
                            aria-disabled={locked ? true : undefined}
                            title={status}
                            onClick={openSettings}
                        >
                            <svg className={styles.logo} width="14px" height="14px" aria-hidden="true">
                                <use xlinkHref={`${symbols}#${connectorIcon(connectorInfoOf(connection))}`} style={CONNECTOR_ICON_STYLE} />
                            </svg>
                            <span className={styles.name}>{name}</span>
                            <span className={styles.health} aria-hidden="true" data-testid="workbook-connection-health">
                                {locked
                                    ? <LockIcon size={12} />
                                    : health === ConnectionHealth.CONNECTING
                                        ? <StatusIndicator status={IndicatorStatus.Running} width="14px" height="14px" />
                                        : (
                                            <svg width="14px" height="14px" viewBox="0 0 16 16">
                                                <circle cx="8" cy="8" r="4" style={{ fill: CONNECTION_HEALTH_COLORS[health] }} />
                                            </svg>
                                        )}
                            </span>
                        </button>
                        {props.onOpenOverview != null && !locked && (
                            <IconButton
                                className={styles.overview}
                                variant={ButtonVariant.Invisible}
                                size={ButtonSize.Tiny}
                                aria-label={`Open the overview of ${name}`}
                                data-testid="workbook-connection-overview"
                                onClick={() => props.onOpenOverview?.(connection.connectionId)}
                            >
                                <ChevronRightIcon size={12} />
                            </IconButton>
                        )}
                    </li>
                );
            })}
            {/* Mounted only while open, the overlay subscribes to the connection */}
            {settingsConnectionId != null && (
                <dependencies.ConnectionSettingsOverlay
                    connectionId={settingsConnectionId}
                    isOpen
                    onClose={() => setSettingsConnectionId(null)}
                    anchorRef={anchorRef}
                    side={AnchorSide.OutsideBottom}
                />
            )}
        </ul>
    );
}

interface Props {
    workbookId: string;
    className?: string;
}

/// The connections that the scripts of a workbook run on, in the order of their first script, as the section
/// "Connections" at the top of a view, above the inputs (docs/wip/workbook_connections.md). The connection of the next
/// script of a workbook without scripts is none, the composer shows it. Renders nothing without connections.
export function WorkbookConnectionStrip(props: Props): React.ReactElement | null {
    const workbook = useWorkbook(props.workbookId);
    const ids = React.useMemo(() => (workbook != null ? scriptConnectionIds(workbook) : []), [workbook]);
    const connections = useConnectionViews(ids);
    const attention = React.useContext(WorkbookConnectionAttentionContext);
    const openOverview = React.useContext(WorkbookConnectionOverviewContext);
    if (connections == null || connections.length === 0) return null;
    return (
        <StageSection label="Connections" className={props.className} testId="workbook-connection-strip">
            <WorkbookConnectionRows connections={connections} attention={attention?.active === true} onOpenOverview={openOverview} />
        </StageSection>
    );
}
