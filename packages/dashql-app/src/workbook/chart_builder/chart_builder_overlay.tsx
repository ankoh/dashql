import * as React from 'react';
import type { TopLevelSpec } from 'vega-lite';

import { ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { useFocusTrap } from '@akohn/dashql-react/dom/focus';
import { Overlay, OverlaySize } from '@akohn/dashql-react/components/overlay';
import { SegmentedControl, SegmentedControlSize } from '@akohn/dashql-react/components/segmented_control';
import { AlertIcon, BracesIcon, ScreenFullIcon, ScreenNormalIcon, ToolsIcon, XIcon } from '@akohn/dashql-react/components/symbol_icon';
import { checkVegaLiteSpec } from '@akohn/dashql-react/vegalite/vegalite_check';
import { QueryExecutionStatus } from '@akohn/dashql/platform/query/query_execution_state';
import type { QueryModel } from '@akohn/dashql-react/models/query_model';
import { VegaLiteView } from '@akohn/dashql-react/components/vegalite_view';
import type { ResolvedVisualizeQuery } from '@akohn/dashql/platform/workbook/script_types';
import { useDashQLCore } from '@akohn/dashql-react/platform/core_provider';
import { chartColumns, newChartSpec } from './chart_columns.js';
import { ChartSpecBuilder } from './chart_spec_builder.js';
import { ChartSpecJsonEditor } from './chart_spec_json_editor.js';
import { encodedFields, inlineSharedEncoding, type ChartSpec } from './chart_spec_paths.js';
import * as styles from './chart_builder.module.css';

const IGNORE_OUTSIDE_CLICK = () => {};
const VEGA_LITE_SCHEMA = 'https://vega.github.io/schema/vega-lite/v6.json';
/// Checking the spec compiles it, wait until the user pauses
const CHECK_DELAY_MS = 200;

const enum ChartBuilderMode {
    Builder = 0,
    Json = 1,
}

/// The spec that the user authored, without the `$schema` and the `data` that the compiler adds. A script without a chart
/// starts with the new chart.
export function authoredChartSpec(visualizeQuery: ResolvedVisualizeQuery | null, newChart: ChartSpec): ChartSpec {
    if (visualizeQuery?.renderer !== 'vegalite') return newChart;
    const spec: ChartSpec = { ...(visualizeQuery.vegaLiteSpec as unknown as ChartSpec) };
    delete spec.$schema;
    delete spec.data;
    return spec;
}

export interface ChartBuilderOverlayProps {
    /// The display name of the script
    scriptName: string;
    /// The chart of the script when the overlay opens
    visualizeQuery: ResolvedVisualizeQuery | null;
    /// The latest query of the script, the preview shows its result
    model: QueryModel | null;
    /// Stage the spec for the `@vis vegalite` tag of the script as a diff to accept or reject
    onChange: (spec: string) => void;
    onClose: () => void;
    dependencies?: ChartBuilderOverlayDependencies;
}

export interface ChartBuilderOverlayDependencies {
    VegaLiteView: typeof VegaLiteView;
}

const DEFAULT_DEPENDENCIES: ChartBuilderOverlayDependencies = { VegaLiteView };

/// Build the chart of a script: a builder or the JSON of the Vega-Lite spec on the left, the chart on the right.
/// Every edit updates the chart and the diff of the script, the user accepts or rejects the diff in the script.
export function ChartBuilderOverlay(props: ChartBuilderOverlayProps): React.ReactElement {
    const dependencies = props.dependencies ?? DEFAULT_DEPENDENCIES;
    const dialogRef = React.useRef<HTMLElement | null>(null);
    const [expanded, setExpanded] = React.useState(false);
    const [mode, setMode] = React.useState<ChartBuilderMode>(ChartBuilderMode.Builder);
    // The overlay owns the spec while it is open, the diff of the script follows it. A new chart starts with the form
    // that the result suggests.
    const core = useDashQLCore();
    const [spec, setSpec] = React.useState<ChartSpec>(() => authoredChartSpec(props.visualizeQuery,
        newChartSpec(core, props.model?.query.status === QueryExecutionStatus.SUCCEEDED ? props.model.result?.schema ?? null : null)));
    const [problems, setProblems] = React.useState<string[]>([]);

    const onChangeRef = React.useRef(props.onChange);
    onChangeRef.current = props.onChange;
    const updateSpec = React.useCallback((next: ChartSpec) => {
        setSpec(next);
        onChangeRef.current(JSON.stringify(next));
    }, []);

    // The builder edits the encoding of a layer only. An encoding that the layers share moves into the layers when
    // the builder shows the spec, the script shows the move as a diff like any other edit.
    React.useLayoutEffect(() => {
        if (mode !== ChartBuilderMode.Builder) return;
        const inlined = inlineSharedEncoding(spec);
        if (inlined != null) updateSpec(inlined);
    }, [mode, spec, updateSpec]);

    // Check the spec once the user pauses, the problems show in the header
    React.useEffect(() => {
        let cancelled = false;
        const timer = setTimeout(() => {
            checkVegaLiteSpec(spec)
                .then(found => { if (!cancelled) setProblems(found); })
                .catch(() => {});
        }, CHECK_DELAY_MS);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [spec]);

    const model = props.model;
    const resultTable = model?.query.status === QueryExecutionStatus.SUCCEEDED ? model.result : null;
    const columns = React.useMemo(() => chartColumns(resultTable?.schema ?? null, encodedFields(spec)), [resultTable, spec]);
    const previewSpec = React.useMemo(() => ({ $schema: VEGA_LITE_SCHEMA, ...spec }) as unknown as TopLevelSpec, [spec]);

    // Focus the dialog, not its first button
    useFocusTrap({
        containerRef: dialogRef as React.RefObject<HTMLElement>,
        initialFocusRef: dialogRef as React.RefObject<HTMLElement>,
        restoreFocusOnCleanUp: true,
    });

    return (
        <Overlay
            centered
            width={OverlaySize.XXL}
            height={OverlaySize.XL}
            maxHeight={OverlaySize.XL}
            preventFocusOnOpen
            onEscape={props.onClose}
            onClickOutside={IGNORE_OUTSIDE_CLICK}
            expanded={expanded}
        >
            <section
                ref={dialogRef}
                className={styles.dialog}
                role="dialog"
                aria-modal="true"
                tabIndex={-1}
                aria-label={`Visualize ${props.scriptName} as Chart`}
                data-expanded={expanded || undefined}
                data-testid="chart-builder-overlay"
            >
                <section className={styles.editor_pane} aria-label="Chart spec">
                    <header className={styles.pane_header}>
                        <h2 className={styles.title}>Visualize as Chart</h2>
                        <div className={styles.spacer} />
                        <SegmentedControl
                            aria-label="Chart editor"
                            size={SegmentedControlSize.Small}
                            onChange={index => setMode(index as ChartBuilderMode)}
                        >
                            <SegmentedControl.IconButton
                                icon={ToolsIcon}
                                aria-label="Builder"
                                selected={mode === ChartBuilderMode.Builder}
                                data-testid="chart-mode-builder"
                            />
                            <SegmentedControl.IconButton
                                icon={BracesIcon}
                                aria-label="JSON"
                                selected={mode === ChartBuilderMode.Json}
                                data-testid="chart-mode-json"
                            />
                        </SegmentedControl>
                    </header>
                    <div className={styles.editor_content}>
                        {mode === ChartBuilderMode.Builder ? (
                            <ChartSpecBuilder
                                spec={spec}
                                columns={columns}
                                onChange={updateSpec}
                                onEditJson={() => setMode(ChartBuilderMode.Json)}
                            />
                        ) : (
                            <ChartSpecJsonEditor initialSpec={spec} onChange={updateSpec} />
                        )}
                    </div>
                </section>
                <section className={styles.preview_pane} aria-label="Chart preview">
                    <header className={styles.pane_header}>
                        {problems.length > 0 && (
                            <div className={styles.diagnostic} role="status" title={problems.join('\n')} data-testid="chart-problems">
                                <AlertIcon size={16} aria-hidden="true" />
                                <span className={styles.diagnostic_text}>{problems[0]}</span>
                            </div>
                        )}
                        <div className={styles.spacer} />
                        <IconButton
                            variant={ButtonVariant.Invisible}
                            size={ButtonSize.Small}
                            aria-label={expanded ? 'Restore size' : 'Expand'}
                            aria-pressed={expanded}
                            onClick={() => setExpanded(e => !e)}
                        >
                            {expanded ? <ScreenNormalIcon size={16} /> : <ScreenFullIcon size={16} />}
                        </IconButton>
                        <IconButton
                            variant={ButtonVariant.Invisible}
                            size={ButtonSize.Small}
                            aria-label="Close chart builder"
                            data-testid="chart-builder-close"
                            onClick={props.onClose}
                        >
                            <XIcon size={16} />
                        </IconButton>
                    </header>
                    <div className={styles.preview_content} data-testid="chart-preview">
                        {resultTable != null ? (
                            <dependencies.VegaLiteView model={model} vegaLiteSpec={previewSpec} />
                        ) : (
                            <p className={styles.preview_empty}>Run the query to preview the chart.</p>
                        )}
                    </div>
                </section>
            </section>
        </Overlay>
    );
}
