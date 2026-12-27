import * as React from 'react';
import symbols from '@akohn/dashql-svg-symbols';
import * as styles from './card_placeholder.module.css';

import { useBrand } from '../brand/brand.js';
import { classNames } from '../dom/classnames.js';
import { QueryExecutionStatus, queryIsDone, type QueryExecutionState } from '@akohn/dashql/platform/query/query_execution_state';

/// The hint of a card before the first run
const RUN_HINT = 'Run the query to see the result';

/// What the query of a card without a result does, null when it did not run and the card shows the hint
function queryStatusMessage(query: QueryExecutionState | null): string | null {
    if (query == null) return null;
    if (!queryIsDone(query.status)) return 'Running the query…';
    if (query.status === QueryExecutionStatus.FAILED) return 'The query failed';
    if (query.status === QueryExecutionStatus.CANCELLED) return 'The query was cancelled';
    return null;
}

/// A card that has nothing to show yet: the logo of the brand, faint, with the message below it.
/// A hint is quieter than a status, it must not compete with the cards that show results. Without a message only the
/// logo shows, e.g. in the skeleton of a card.
export function CardPlaceholder(props: { message?: string; hint?: boolean }): React.ReactElement {
    const logo = useBrand().logo;
    return (
        <div className={styles.root} data-testid="card-placeholder">
            <svg
                className={classNames(styles.logo, { [styles.logo_wordmark]: logo.wordmark })}
                style={logo.wordmark ? { aspectRatio: logo.aspectRatio } : undefined}
                aria-hidden="true"
            >
                <use xlinkHref={`${logo.url ?? symbols}#${logo.symbol}`} />
            </svg>
            {props.message != null && <span className={props.hint ? styles.hint : styles.message}>{props.message}</span>}
        </div>
    );
}

/// The placeholder of a card whose query has no result: the hint to run it, else what the query does
export function QueryStatusPlaceholder(props: { query: QueryExecutionState | null }): React.ReactElement {
    const status = queryStatusMessage(props.query);
    return status != null ? <CardPlaceholder message={status} /> : <CardPlaceholder message={RUN_HINT} hint />;
}
