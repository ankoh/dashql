import * as React from 'react';
import type * as core from '@akohn/dashql';

import { useQueryModel } from '@akohn/dashql-react/models/query_model';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { Button, ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { TableColumnHeader } from '@akohn/dashql-react/components/data_table/data_table';
import { SyncIcon, TableIcon } from '@akohn/dashql-react/components/symbol_icon';
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { QueryExecutionStatus, QueryType } from '@akohn/dashql/platform/query/query_execution_state';
import { DataTableView } from '../../results/data_table_view.js';
import { QueryProgressPanel } from '../../results/query_progress_panel.js';
import * as styles from './connections_page.module.css';

interface Props {
    connection: ConnectionState;
    relation: core.RelationDescriptionView;
    /// Open the settings of the connection, where it connects
    onConnect: (anchor: HTMLButtonElement) => void;
}

/// The first rows of a relation. They are read when the user asks for them, a query costs time and money on a remote
/// database, and go with the component: the page shows one per relation.
export function RelationPreview({ connection, relation, onConnect }: Props): React.ReactElement {
    const runtime = useRuntime();
    const { connectionId } = connection;
    const [queryId, setQueryId] = React.useState<number | null>(null);
    const model = useQueryModel(queryId);

    // The query stops and its result goes with the preview, or with the next query
    React.useEffect(() => {
        if (queryId == null) return;
        return () => {
            void runtime.cancel(queryId).finally(() => runtime.dispatch({ computation: queryId }, { kind: 'deleteComputation' }));
        };
    }, [runtime, queryId]);

    const run = () => {
        const [nextQueryId, result] = runtime.execute(connectionId, {
            query: relation.previewQuery,
            metadata: {
                queryType: QueryType.USER_PROVIDED,
                title: `Preview of ${relation.qualifiedName}`,
                description: null,
                issuer: 'Connections',
                userProvided: false,
            },
            analyzeResults: true,
        });
        // The state of the query tells its error
        result.catch(() => {});
        setQueryId(nextQueryId);
    };

    const status = model?.query.status ?? null;
    const failed = status === QueryExecutionStatus.FAILED;
    const filled = status === QueryExecutionStatus.SUCCEEDED && model?.computation != null;
    const online = connection.connectionHealth === ConnectionHealth.ONLINE;
    let content: React.ReactNode;
    if (model != null && filled) {
        content = <DataTableView className={styles.preview_table} model={model.computation!} columnHeader={TableColumnHeader.OnlyColumnName} fillHeight />;
    } else if (model != null && !failed && status !== QueryExecutionStatus.CANCELLED) {
        content = (
            <div className={styles.preview_center} data-testid="relation-preview-running">
                <QueryProgressPanel query={model.query} />
                <Button size={ButtonSize.Small} onClick={() => void model.cancel()}>Cancel</Button>
            </div>
        );
    } else {
        content = (
            <div className={styles.preview_center}>
                {failed && <p className={styles.preview_error} role="alert">{model?.query.error?.message ?? 'The query failed'}</p>}
                {online
                    ? <Button leadingVisual={failed ? SyncIcon : TableIcon} onClick={run} data-testid="relation-preview-run">{failed ? 'Retry' : 'Preview rows'}</Button>
                    : <Button onClick={event => onConnect(event.currentTarget)} data-testid="relation-preview-connect">Connect</Button>}
            </div>
        );
    }
    return (
        <section className={styles.preview} aria-label="Preview" data-testid="relation-preview">
            <header className={styles.preview_header}>
                <h3 className={styles.section_label}>
                    {filled ? `Preview · first ${relation.previewRowLimit} rows` : 'Preview'}
                </h3>
                {filled && online && (
                    <IconButton variant={ButtonVariant.Invisible} size={ButtonSize.Small} aria-label="Refresh the preview" onClick={run}>
                        <SyncIcon size={14} />
                    </IconButton>
                )}
            </header>
            <div className={styles.preview_body}>{content}</div>
        </section>
    );
}
