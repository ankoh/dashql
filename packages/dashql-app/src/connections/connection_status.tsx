import { ConnectionHealth, ConnectionStatus } from '@akohn/dashql/platform/connections/connection_state';
import { IndicatorStatus, StatusIndicator, STATUS_COLOR_FAILED, STATUS_COLOR_IN_PROGRESS, STATUS_COLOR_OTHER, STATUS_COLOR_SUCCESS } from '@akohn/dashql-react/components/status_indicator';

export const CONNECTION_HEALTH_NAMES: string[] = [
    "Disconnected",
    "Connecting",
    "Cancelled",
    "Connected",
    "Failed",
]

export const CONNECTION_HEALTH_COLORS: string[] = [
    STATUS_COLOR_OTHER,
    STATUS_COLOR_IN_PROGRESS,
    STATUS_COLOR_OTHER,
    STATUS_COLOR_SUCCESS,
    STATUS_COLOR_FAILED,
];

interface ConnectionHealthIconProps {
    health: ConnectionHealth | null;
    /// The width and height in px, 16 by default
    size?: number;
    className?: string;
    /// The test id of the dot
    testId?: string;
}

/// The health of a connection: a dot in the color of the health, a spinner while it connects
export function ConnectionHealthIcon(props: ConnectionHealthIconProps) {
    const size = `${props.size ?? 16}px`;
    const health = props.health ?? ConnectionHealth.NOT_STARTED;
    if (health === ConnectionHealth.CONNECTING) {
        return <StatusIndicator className={props.className} status={IndicatorStatus.Running} width={size} height={size} />;
    }
    return (
        <svg className={props.className} width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" data-testid={props.testId}>
            <circle cx="8" cy="8" r="4" style={{ fill: CONNECTION_HEALTH_COLORS[health] ?? CONNECTION_HEALTH_COLORS[ConnectionHealth.NOT_STARTED] }} />
        </svg>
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
