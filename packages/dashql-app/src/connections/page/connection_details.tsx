import * as React from 'react';

import { StatusPill, type IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';
import * as styles from './connections_page.module.css';

export interface ConnectionDetail {
    label: string;
    /// Without a value the detail doesn't show
    value: string | null | undefined;
    /// Shows the value as the pill of a status
    status?: IndicatorStatus;
}

/// What a connection is: its values in a row, each below its label. The row wraps where the window has no room.
export function ConnectionDetails(props: { details: readonly ConnectionDetail[] }): React.ReactElement {
    return (
        <dl className={styles.details} aria-label="Connection details" data-testid="connection-details">
            {props.details.map(({ label, value, status }) => value && (
                <div key={label} className={styles.detail}>
                    <dt className={styles.detail_label}>{label}</dt>
                    <dd className={styles.detail_value} title={value}>{status == null ? value : <StatusPill className={styles.status} status={status}>{value}</StatusPill>}</dd>
                </div>
            ))}
        </dl>
    );
}
