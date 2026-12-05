import * as React from 'react';
import * as connection from '@akohn/dashql-jsonschema/connection.js';
import symbols from '@akohn/dashql-svg-symbols';

import * as style from './connection_inline_header.module.css';

import { PlugIcon, XIcon } from '@akohn/dashql-react/components/symbol_icon';

import { Button, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { ConnectionHealth, ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { ConnectorInfo } from '@akohn/dashql/platform/connections/connector_info';
import { IndicatorStatus, StatusIndicator } from '@akohn/dashql-react/components/status_indicator';
import { SegmentedControl } from '@akohn/dashql-react/components/segmented_control';
import { getConnectionHealthIndicator, getConnectionStatusText } from './connection_status.js';
import { useLogger } from '../host/logger_provider.js';
import { CONNECTOR_ICON_STYLE, useConnectorIcon } from './connector_icon.js';
import { useConnectionList, useConnectionViews, useOptionalRuntime } from '@akohn/dashql-react/hooks';
import { useConnectionLabeler } from '../workbook/connections/connection_labels.js';


interface Props {
    connector: ConnectorInfo;
    connection: ConnectionState | null;
    wrongPlatform: boolean;
    setupConnection?: () => void;
    cancelSetup?: () => void;
    resetSetup?: () => void;
    protocol?: connection.HyperProtocol;
    protocols?: connection.HyperProtocol[];
    onProtocolChange?: (protocol: connection.HyperProtocol) => void;
    freezeInput?: boolean;
    embedded?: boolean;
    onClose?: () => void;
    connectorNameAction?: React.ReactNode;
    statusText?: string;
    indicatorStatus?: IndicatorStatus;
    statusError?: string | null;
    connectionHealth?: ConnectionHealth;
}

const PROTOCOL_LABELS: Record<connection.HyperProtocol, string> = {
    WASM: "WASM",
    V3_GRPC: "gRPC",
    V3_HTTP: "HTTP",
    V3_HTTP_LINK: "HTTP link",
};

export function ConnectionInlineHeader(props: Props): React.ReactElement {
    const connectorIcon = useConnectorIcon();
    const logger = useLogger();
    // The other connections of the authentication of the connection: the same server as the same user, they connect
    // and disconnect with it and share its login (docs/design/connection_authentication.md). The runtime decides, asked
    // again when the list of the connections or the params of the connection change.
    const runtime = useOptionalRuntime();
    const list = useConnectionList();
    const labelOf = useConnectionLabeler();
    const connectionId = props.connection?.connectionId ?? null;
    const params = props.connection?.params;
    const sharedIds = React.useMemo(
        () => (runtime == null || connectionId == null ? [] : runtime.connectionsOfAuthentication(connectionId)),
        // The params and the list change what the runtime answers
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [runtime, connectionId, params, list],
    );
    const sharedWith = (useConnectionViews(sharedIds) ?? []).map(other => labelOf(other).text);

    // Get the action button.
    // Suppress the header button when no setup/cancel/reset handler is provided.
    const headerActionsProvided = props.setupConnection || props.cancelSetup || props.resetSetup;
    const connectionHealth = props.connectionHealth ?? props.connection?.connectionHealth;
    let connectButton: React.ReactElement = <div />;
    if (headerActionsProvided) {
        switch (connectionHealth) {
            case ConnectionHealth.NOT_STARTED:
            case ConnectionHealth.CANCELLED:
            case ConnectionHealth.FAILED:
                connectButton = (
                    <Button
                        variant={ButtonVariant.Primary}
                        leadingVisual={props.embedded ? undefined : PlugIcon}
                        data-testid="connection-setup"
                        onClick={props.setupConnection}
                        disabled={props.wrongPlatform || !props.setupConnection}
                    >
                        {props.embedded ? "Select" : "Connect"}
                    </Button>
                );
                break;
            case ConnectionHealth.CONNECTING:
                connectButton = (
                    <Button
                        variant={ButtonVariant.Danger}
                        leadingVisual={XIcon}
                        data-testid="connection-cancel"
                        onClick={props.cancelSetup}
                        disabled={!props.cancelSetup}
                    >
                        Cancel
                    </Button>
                );
                break;
            case ConnectionHealth.ONLINE:
                connectButton = (
                    <Button
                        variant={ButtonVariant.Danger}
                        leadingVisual={XIcon}
                        data-testid="connection-reset"
                        onClick={props.resetSetup}
                        disabled={!props.resetSetup}
                    >
                        Disconnect
                    </Button>
                );
                break;
        }
    }

    // An open connection keeps its protocol, switching it would replace the settings page underneath it
    const protocolLocked = props.freezeInput || (props.connection?.open ?? false);

    // Get the connection status
    let statusText: string = props.statusText ?? "";
    let indicatorStatus: IndicatorStatus = props.indicatorStatus ?? IndicatorStatus.None;
    if (props.wrongPlatform) {
        statusText = "Connector is unavailable on this platform";
        indicatorStatus = IndicatorStatus.Skip;
    } else if (props.statusText == null && props.indicatorStatus == null) {
        statusText = getConnectionStatusText(props.connection?.connectionStatus, logger);
        indicatorStatus = getConnectionHealthIndicator(props.connection?.connectionHealth ?? null);
    }

    // Get the connection error (if any)
    const connectionError = props.statusError ?? props.connection?.details.error?.message;

    return (
        <div className={style.container}>
            <div className={style.header_row}>
                <div className={style.connector_info}>
                    <div className={style.connector_icon}>
                        <svg width="20px" height="24px">
                            <use xlinkHref={`${symbols}#${connectorIcon(props.connector)}`} style={CONNECTOR_ICON_STYLE} />
                        </svg>
                    </div>
                    <div className={style.connector_name} data-testid="connector-name">
                        {props.connector.names.displayLong}
                    </div>
                    {props.connectorNameAction}
                </div>
                <div className={style.actions}>
                    {props.protocol !== undefined && props.onProtocolChange && props.protocols && props.protocols.length > 1 && (
                        <div title={protocolLocked ? "Disconnect to switch the protocol" : undefined}>
                            <SegmentedControl
                                aria-label="Attached database protocol"
                                onChange={(index) => {
                                    if (!protocolLocked) props.onProtocolChange!(props.protocols![index]);
                                }}
                            >
                                {props.protocols.map(p => (
                                    <SegmentedControl.Button
                                        key={p}
                                        selected={props.protocol === p}
                                        disabled={protocolLocked}
                                        data-testid="protocol-option"
                                        data-protocol={p}
                                    >
                                        {PROTOCOL_LABELS[p]}
                                    </SegmentedControl.Button>
                                ))}
                            </SegmentedControl>
                        </div>
                    )}
                    {props.onClose && (
                        <IconButton
                            variant={ButtonVariant.Invisible}
                            aria-label="Close"
                            data-testid="connection-close"
                            onClick={props.onClose}
                        >
                            <XIcon />
                        </IconButton>
                    )}
                </div>
            </div>
            <div className={style.status_row}>
                {!props.embedded && (
                    <div className={style.status_left} data-testid="connection-status">
                        <div className={style.status_indicator}>
                            <StatusIndicator status={indicatorStatus} />
                        </div>
                        <div className={style.status_text}>
                            {statusText}
                        </div>
                        {connectionError && (
                            <div className={style.status_error}>
                                {connectionError}
                            </div>
                        )}
                    </div>
                )}
                {props.embedded && (
                    <div className={style.embedded_label} data-testid="embedded-engine-label">
                        Embedded Engine
                    </div>
                )}
                <div className={style.status_right}>
                    {connectButton}
                </div>
            </div>
            {sharedWith.length > 0 && (
                <div className={style.shared_with} data-testid="connection-shared-authentication">
                    Shares its login with {joinNames(sharedWith)}, they connect and disconnect together
                </div>
            )}
        </div>
    );
}

/// Names joined for a sentence: `a`, `a and b`, `a, b and c`
function joinNames(names: string[]): string {
    if (names.length <= 1) return names.join('');
    return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
