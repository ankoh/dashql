import * as React from 'react';
import type * as core from '@akohn/dashql';

import { useQueryModel } from '@akohn/dashql-react/models/query_model';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { AnchoredOverlay } from '@akohn/dashql-react/components/anchored_overlay';
import { AnchorAlignment, AnchorSide } from '@akohn/dashql-react/dom/anchored_position';
import { Button, ButtonSize, ButtonVariant } from '@akohn/dashql-react/components/button';
import { SegmentedControl, SegmentedControlSize } from '@akohn/dashql-react/components/segmented_control';
import { TableColumnHeader } from '@akohn/dashql-react/components/data_table/data_table';
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { QueryExecutionStatus, QueryType } from '@akohn/dashql/platform/query/query_execution_state';
import { QueryProgressPanel } from '../../results/query_progress_panel.js';
import { QueryResultDetails } from '../../results/query_result_details.js';
import * as styles from './connections_page.module.css';

/// The height that the table of a sample may take, its rows scroll then
const MAX_TABLE_HEIGHT = 480;

interface Props {
    connection: ConnectionState;
    relation: core.RelationDescriptionView;
}

function formatRows(rows: number): string {
    return `${rows.toLocaleString()} rows`;
}

const STRATEGY_LABELS: Record<core.SampleStrategyView, string> = {
    firstRows: 'First rows',
    tableSample: 'Table sample',
};

/// A number of rows as a step of a slider, e.g. 10k or 1M
function formatStep(rows: number): string {
    return rows < 1_000_000 ? `${rows / 1000}k` : `${rows / 1_000_000}M`;
}

interface RowsSliderProps {
    label: string;
    /// The numbers of rows of the steps
    steps: number[];
    rows: number;
    onChange: (rows: number) => void;
    'data-testid': string;
}

/// A slider that steps through numbers of rows
function RowsSlider({ label, steps, rows, onChange, 'data-testid': testId }: RowsSliderProps): React.ReactElement {
    return (
        <label className={styles.sample_option}>
            {label}
            <input
                className={styles.sample_slider}
                type="range"
                min={0}
                max={steps.length - 1}
                step={1}
                value={steps.indexOf(rows)}
                aria-label={label}
                aria-valuetext={formatRows(rows)}
                data-testid={testId}
                onChange={event => onChange(steps[event.currentTarget.valueAsNumber])}
            />
            <span className={styles.sample_steps} aria-hidden="true">
                {steps.map(step => <span key={step}>{formatStep(step)}</span>)}
            </span>
        </label>
    );
}

interface SampleSizeButtonProps {
    /// The samples of a strategy
    samples: core.RelationSampleView[];
    selected: core.RelationSampleView;
    disabled: boolean;
    onSelectRows: (rows: number) => void;
    onSelectFirstRows: (rows: number) => void;
}

/// The size of the sample and the rows that it is picked from, a click opens their sliders
function SampleSizeButton({ samples, selected, disabled, onSelectRows, onSelectFirstRows }: SampleSizeButtonProps): React.ReactElement {
    const [open, setOpen] = React.useState(false);
    const buttonRef = React.useRef<HTMLButtonElement>(null);
    const { rows, firstRows } = selected;
    const sizes = [...new Set(samples.map(sample => sample.rows))];
    const firstRowsSteps = [...new Set(samples.flatMap(sample => sample.firstRows ?? []))];
    return (
        <AnchoredOverlay
            open={open}
            onOpen={() => setOpen(true)}
            onClose={() => setOpen(false)}
            anchorRef={buttonRef}
            returnFocusRef={buttonRef}
            side={AnchorSide.OutsideBottom}
            align={AnchorAlignment.End}
            renderAnchor={anchorProps => (
                <Button {...anchorProps} ref={buttonRef} variant={ButtonVariant.Invisible} size={ButtonSize.Small} disabled={disabled} data-testid="relation-sample-rows">
                    {firstRows == null ? `${formatStep(rows)} rows` : `${formatStep(rows)} of the first ${formatStep(firstRows)} rows`}
                </Button>
            )}
        >
            <div className={styles.sample_options} role="dialog" aria-label="Size of the sample">
                <RowsSlider label="Rows of the sample" steps={sizes} rows={rows} onChange={onSelectRows} data-testid="relation-sample-slider" />
                {firstRows != null && (
                    <RowsSlider label="Picked from the first rows" steps={firstRowsSteps} rows={firstRows} onChange={onSelectFirstRows} data-testid="relation-sample-first-rows" />
                )}
                <p className={styles.sample_hint}>
                    {firstRows == null
                        ? 'Covers the whole table, only for base tables'
                        : 'Reads no more than the first rows, also of views and external tables'}
                </p>
            </div>
        </AnchoredOverlay>
    );
}

/// The random sample of the rows of a relation: the button with its size, the strategies of the connector
/// and the button that reads the sample. Its result is analyzed like that of a script, the plots of the columns summarize the relation. A query
/// costs time and money on a remote database, only a click runs it. The result goes with the relation.
export function RelationSample({ connection, relation }: Props): React.ReactElement {
    const runtime = useRuntime();
    const { connectionId } = connection;
    // The first strategy is the default
    const [strategy, setStrategy] = React.useState(relation.samples[0].strategy);
    const [rows, setRows] = React.useState(relation.defaultSampleRows);
    const [firstRows, setFirstRows] = React.useState(relation.defaultFirstRows);
    const samples = relation.samples.filter(sample => sample.strategy === strategy);
    const selected = samples.find(sample => sample.rows === rows && (sample.firstRows ?? firstRows) === firstRows)!;
    const strategies = [...new Set(relation.samples.map(sample => sample.strategy))];
    /// The sample of the latest query, the selection may change after it
    const [computed, setComputed] = React.useState(selected);
    const [queryId, setQueryId] = React.useState<number | null>(null);
    const model = useQueryModel(queryId);

    // The query stops and its result goes with the relation, or with the next query
    React.useEffect(() => {
        if (queryId == null) return;
        return () => {
            void runtime.cancel(queryId).finally(() => runtime.dispatch({ computation: queryId }, { kind: 'deleteComputation' }));
        };
    }, [runtime, queryId]);

    const compute = () => {
        const [nextQueryId, result] = runtime.execute(connectionId, {
            query: selected.query,
            metadata: {
                queryType: QueryType.USER_PROVIDED,
                title: `Sample of ${relation.qualifiedName}`,
                description: null,
                issuer: 'Connections',
                userProvided: false,
            },
            analyzeResults: true,
        });
        // The state of the query tells its error
        result.catch(() => {});
        setQueryId(nextQueryId);
        setComputed(selected);
    };

    const online = connection.connectionHealth === ConnectionHealth.ONLINE;
    const status = model?.query.status ?? null;
    const ended = status === QueryExecutionStatus.SUCCEEDED || status === QueryExecutionStatus.FAILED || status === QueryExecutionStatus.CANCELLED;
    const running = queryId != null && !ended;

    let body: React.ReactElement;
    if (running) {
        body = <>{model != null && <QueryProgressPanel query={model.query} />}</>;
    } else if (model != null && status === QueryExecutionStatus.SUCCEEDED) {
        body = <QueryResultDetails model={model} title={computed.firstRows == null ? 'From the whole table' : `From the first ${formatStep(computed.firstRows)} rows`} fitHeight maxHeight={MAX_TABLE_HEIGHT} columnHeader={TableColumnHeader.WithColumnPlots} />;
    } else if (status === QueryExecutionStatus.FAILED) {
        body = <p className={styles.sample_error} role="alert">{model?.query.error?.message ?? 'The query failed'}</p>;
    } else {
        body = (
            <p className={styles.sample_notice}>
                {!online ? 'Connect to sample the rows'
                    : status === QueryExecutionStatus.CANCELLED ? 'The sample was cancelled'
                        : 'Compute a random sample to see rows and the distribution of every column'}
            </p>
        );
    }
    return (
        <section className={styles.box} aria-label="Sample" data-testid="relation-sample">
            <header className={styles.box_header}>
                <h3 className={styles.box_title}>Sample</h3>
                <div className={styles.sample_controls}>
                    <SampleSizeButton
                        samples={samples}
                        selected={selected}
                        disabled={!online || running}
                        onSelectRows={setRows}
                        onSelectFirstRows={setFirstRows}
                    />
                    {strategies.length > 1 && (
                        <SegmentedControl aria-label="Strategy of the sample" size={SegmentedControlSize.Small} onChange={index => setStrategy(strategies[index])}>
                            {strategies.map(option => (
                                <SegmentedControl.Button
                                    key={option}
                                    selected={option === strategy}
                                    disabled={!online || running}
                                    data-testid="relation-sample-strategy"
                                    data-strategy={option}
                                >
                                    {STRATEGY_LABELS[option]}
                                </SegmentedControl.Button>
                            ))}
                        </SegmentedControl>
                    )}
                    {running
                        ? <Button className={styles.sample_compute} size={ButtonSize.Small} onClick={() => void model?.cancel()} data-testid="relation-sample-cancel">Cancel</Button>
                        : <Button className={styles.sample_compute} variant={ButtonVariant.Primary} size={ButtonSize.Small} disabled={!online} onClick={compute} data-testid="relation-sample-compute">Compute</Button>}
                </div>
            </header>
            {body}
        </section>
    );
}
