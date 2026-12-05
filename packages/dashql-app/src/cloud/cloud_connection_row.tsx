import * as React from 'react';
import * as styles from './cloud_connection_row.module.css';
import symbols from '@akohn/dashql-svg-symbols';

import { Button, ButtonSize, ButtonVariant } from '@akohn/dashql-react/components/button';
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { CONNECTION_HEALTH_COLORS, CONNECTION_HEALTH_NAMES } from '../connections/connection_status.js';
import { CONNECTOR_ICON_STYLE, useConnectorIcon } from '../connections/connector_icon.js';
import { connectorInfoOf } from '@akohn/dashql/platform/connections/connection_state';
import type { CloudLogin } from './cloud_login.js';

// A connection of the cloud setup in one line: the logo of its connector, its name, its health and actions.

export function CloudConnectionRow(props: { connection: ConnectionState; children?: React.ReactNode }): React.ReactElement {
    const connectorIcon = useConnectorIcon();
    const health = props.connection.connectionHealth;
    const healthName = CONNECTION_HEALTH_NAMES[health];
    return (
        <div className={styles.row} data-testid="cloud-connection-row">
            <svg className={styles.icon} width="16px" height="16px" aria-hidden="true">
                <use xlinkHref={`${symbols}#${connectorIcon(connectorInfoOf(props.connection))}`} style={CONNECTOR_ICON_STYLE} />
            </svg>
            <span className={styles.name}>{props.connection.label.text}</span>
            <svg className={styles.health} width="8px" height="8px" viewBox="0 0 8 8" role="img" aria-label={healthName}>
                <title>{healthName}</title>
                <circle cx="4" cy="4" r="4" style={{ fill: CONNECTION_HEALTH_COLORS[health] }} />
            </svg>
            <div className={styles.actions}>{props.children}</div>
        </div>
    );
}

/// The row of a cloud that is not online with its login: Cancel while it connects, else Log In, and the error of a failed
/// login below it. The children are the actions before the login, e.g. the settings of the cloud setup.
export function CloudLoginRow(props: { cloud: ConnectionState; login: CloudLogin; errorClassName?: string; children?: React.ReactNode }): React.ReactElement {
    const { cloud, login } = props;
    const error = cloud.connectionHealth === ConnectionHealth.FAILED ? cloud.details.error?.message ?? null : null;
    return (
        <>
            <CloudConnectionRow connection={cloud}>
                {props.children}
                {cloud.connectionHealth === ConnectionHealth.CONNECTING
                    ? <Button variant={ButtonVariant.Default} size={ButtonSize.Small} onClick={login.cancel}>Cancel</Button>
                    : (
                        <Button variant={ButtonVariant.Primary} size={ButtonSize.Small} disabled={!login.available}
                            onClick={() => void login.login()} data-testid="cloud-log-in">
                            Log In
                        </Button>
                    )}
            </CloudConnectionRow>
            {error != null && <p className={props.errorClassName} role="alert">{error}</p>}
        </>
    );
}
