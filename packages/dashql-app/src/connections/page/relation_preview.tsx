import * as React from 'react';
import type * as core from '@akohn/dashql';

import { useQueryModel } from '@akohn/dashql-react/models/query_model';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { Button, ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { TableColumnHeader } from '@akohn/dashql-react/components/data_table/data_table';
import { ResultTableOverlay } from '@akohn/dashql-react/components/query_result/result_table_overlay';
import { SymbolIcon, SyncIcon } from '@akohn/dashql-react/components/symbol_icon';
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { QueryExecutionStatus, QueryType } from '@akohn/dashql/platform/query/query_execution_state';
import { QueryProgressPanel } from '../../results/query_progress_panel.js';
import { QueryResultDetails } from '../../results/query_result_details.js';
import * as styles from './connections_page.module.css';

const PreviewIcon = SymbolIcon('table_search_16');

interface Props {
    connection: ConnectionState;
    relation: core.RelationDescriptionView;
}

/// The button that reads the first rows of a relation and shows them in a card over the page. A query costs time and
/// money on a remote database, only a click runs it. Its result goes with the card. The button is disabled without a
/// connected connection.
export function RelationPreview({ connection, relation }: Props): React.ReactElement {
    const runtime = useRuntime();
    const { connectionId } = connection;
    const [queryId, setQueryId] = React.useState<number | null>(null);
    const model = useQueryModel(queryId);

    // The query stops and its result goes when the card closes, with the relation, or with the next query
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
    const online = connection.connectionHealth === ConnectionHealth.ONLINE;
    return (
        <>
            <IconButton
                variant={ButtonVariant.Invisible}
                size={ButtonSize.Small}
                onClick={run}
                disabled={!online}
                aria-label={online ? 'Preview the rows' : 'Connect to preview the rows'}
                data-testid="relation-preview"
            >
                <PreviewIcon />
            </IconButton>
            {queryId != null && (
                <ResultTableOverlay
                    scriptName={`${relation.qualifiedName} · first ${relation.previewRowLimit} rows`}
                    subject="Preview"
                    onClose={() => setQueryId(null)}
                >
                    {layout => model != null && status === QueryExecutionStatus.SUCCEEDED
                        ? <QueryResultDetails model={model} fitHeight={layout.fitHeight} maxHeight={layout.maxHeight} columnHeader={TableColumnHeader.WithColumnPlots} />
                        : <div className={styles.preview_center}>
                            {status === QueryExecutionStatus.FAILED ? <>
                                <p className={styles.preview_error} role="alert">{model?.query.error?.message ?? 'The query failed'}</p>
                                <Button leadingVisual={SyncIcon} onClick={run} data-testid="relation-preview-retry">Retry</Button>
                            </> : model != null && <QueryProgressPanel query={model.query} />}
                        </div>}
                </ResultTableOverlay>
            )}
        </>
    );
}
