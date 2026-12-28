import * as React from 'react';
import { ConnectionHealth, ConnectionStatus, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { describeErrorData } from '@akohn/dashql/platform/logger/logger';
import { IndicatorStatus, StatusDot, STATUS_COLOR_FAILED, STATUS_COLOR_IN_PROGRESS, STATUS_COLOR_OTHER, STATUS_COLOR_SUCCESS } from '@akohn/dashql-react/components/status_indicator';

export const CONNECTION_HEALTH_NAMES: string[] = [
    "Disconnected",
    "Connecting",
    "Cancelled",
    "Connected",
    "Failed",
]

/// The colors of the marks that a canvas draws itself, the same as those of the dots
export const CONNECTION_HEALTH_COLORS: string[] = [
    STATUS_COLOR_OTHER,
    STATUS_COLOR_IN_PROGRESS,
    STATUS_COLOR_OTHER,
    STATUS_COLOR_SUCCESS,
    STATUS_COLOR_FAILED,
];

interface ConnectionHealthDotProps {
    health: ConnectionHealth;
    className?: string;
}

/// The health of a connection where only a mark has room, its tooltip names the health
export function ConnectionHealthDot(props: ConnectionHealthDotProps): React.ReactElement {
    return (
        <StatusDot
            className={props.className}
            status={getConnectionHealthIndicator(props.health)}
            size={8}
            title={CONNECTION_HEALTH_NAMES[props.health]}
        />
    );
}

/// How far the setup of a connection got, as the user reads it
export const CONNECTION_STATUS_TEXTS: Record<ConnectionStatus, string> = {
    [ConnectionStatus.NOT_STARTED]: "Disconnected",
    [ConnectionStatus.AUTH_STARTED]: "Starting authorization",
    [ConnectionStatus.AUTH_CANCELLED]: "Cancelled authorization",
    [ConnectionStatus.AUTH_FAILED]: "Authorization failed",
    [ConnectionStatus.PKCE_GENERATION_STARTED]: "Generating PKCE challenge",
    [ConnectionStatus.PKCE_GENERATED]: "Generated PKCE challenge",
    [ConnectionStatus.WAITING_FOR_OAUTH_CODE_VIA_LINK]: "Waiting for OAuth code",
    [ConnectionStatus.WAITING_FOR_OAUTH_CODE_VIA_WINDOW]: "Waiting for OAuth code",
    [ConnectionStatus.OAUTH_CODE_RECEIVED]: "Received OAuth code",
    [ConnectionStatus.ACCESS_TOKEN_REQUESTED]: "Requesting access token",
    [ConnectionStatus.ACCESS_TOKEN_RECEIVED]: "Received access token",
    [ConnectionStatus.CORE_ACCESS_TOKEN_RECEIVED]: "Received Core access token",
    [ConnectionStatus.DATA_CLOUD_TOKEN_REQUESTED]: "Requesting Data Cloud access token",
    [ConnectionStatus.DATA_CLOUD_TOKEN_RECEIVED]: "Received Data Cloud access token",
    [ConnectionStatus.CHANNEL_SETUP_STARTED]: "Creating channel",
    [ConnectionStatus.CHANNEL_SETUP_FAILED]: "Failed to create channel",
    [ConnectionStatus.CHANNEL_SETUP_CANCELLED]: "Cancelled channel setup",
    [ConnectionStatus.CHANNEL_READY]: "Channel is ready",
    [ConnectionStatus.HEALTH_CHECK_STARTED]: "Health check started",
    [ConnectionStatus.HEALTH_CHECK_FAILED]: "Health check failed",
    [ConnectionStatus.HEALTH_CHECK_CANCELLED]: "Health check cancelled",
    [ConnectionStatus.HEALTH_CHECK_SUCCEEDED]: "Health check succeeded",
};

/// The status of a connection in words: the step of a setup that runs, failed or was cancelled, else the health
export function connectionStatusText(connection: Pick<ConnectionState, 'connectionHealth' | 'connectionStatus'>): string {
    return connection.connectionHealth === ConnectionHealth.ONLINE
        ? CONNECTION_HEALTH_NAMES[ConnectionHealth.ONLINE]
        : CONNECTION_STATUS_TEXTS[connection.connectionStatus];
}

/// Why the last setup of a connection failed, null without an error
export function connectionErrorText(connection: Pick<ConnectionState, 'details'>): string | null {
    const error = connection.details.error;
    return error == null ? null : describeErrorData(error.message, error.data ?? {});
}

export function getConnectionHealthIndicator(health: ConnectionHealth | null) {
    switch (health) {
        case ConnectionHealth.NOT_STARTED:
            return IndicatorStatus.None;
        case ConnectionHealth.ONLINE:
            return IndicatorStatus.Succeeded;
        case ConnectionHealth.FAILED:
            return IndicatorStatus.Failed;
        case ConnectionHealth.CONNECTING:
            return IndicatorStatus.Running;
        default:
            return IndicatorStatus.None;
    }
}
