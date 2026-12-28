import * as React from 'react';

import { classNames } from '@akohn/dashql-react/dom/classnames';
import * as styles from './connections_page.module.css';

export interface ConnectionDetail {
    label: string;
    value: string;
}

/// What a connection is, its labeled values in two columns, in one where the window has no room
export function ConnectionDetails(props: { details: readonly ConnectionDetail[] }): React.ReactElement {
    return (
        <dl className={classNames(styles.card, styles.details)} aria-label="Connection details" data-testid="connection-details">
            {props.details.map(({ label, value }) => (
                <div key={label} className={styles.detail}>
                    <dt className={styles.detail_label}>{label}</dt>
                    <dd className={styles.detail_value} title={value}>{value}</dd>
                </div>
            ))}
        </dl>
    );
}
