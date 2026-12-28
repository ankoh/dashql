import * as React from 'react';
import * as styles from './script_card_footer.module.css';

import icons from '@akohn/dashql-svg-symbols';

import type { QueryModel } from '@akohn/dashql-react/models/query_model';
import { QueryResultView } from '../../results/query_result_view.js';
import { TableColumnHeader } from '@akohn/dashql-react/components/data_table/data_table';
import { classNames } from '@akohn/dashql-react/dom/classnames';
import { VisualizationDispatch } from '../../results/visualization_dispatch.js';
import type { CardCaption, ResolvedVisualizeQuery } from '@akohn/dashql/platform/workbook/script_types';
import { TraceLogPanel } from '../trace_log_panel.js';
import { QueryProgressPanel } from '../../results/query_progress_panel.js';
import { hasQueryProgress } from '@akohn/dashql-react/components/query_progress/query_progress_panel';
import { TabHeader, formatRowCountDetail } from '@akohn/dashql-react/components/tab_header';
import { resultRowCount } from '@akohn/dashql-react/components/query_result/query_result_toolbar';
import { QueryResultHeader } from '../../results/query_result_header.js';
import { ChartDownloadButton } from '@akohn/dashql-react/components/visualization/chart_download_button';
import { ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { ScreenFullIcon } from '@akohn/dashql-react/components/symbol_icon';
import { Deferred } from '@akohn/dashql-react/components/deferred';
import { Skeleton } from '@akohn/dashql-react/components/skeleton';

const FEED_LIMIT_RESULT_ROWS = 6;
/// The height of the table of a script card that shows more rows in place, with the column plots. It scrolls the rows
/// that don't fit.
const FEED_MORE_ROWS_TABLE_HEIGHT = 480;
/// The Log tab's viewport auto-expands to fit its rows and caps at this many (then scrolls).
const FEED_LIMIT_LOG_ROWS = 6;
/// Cap the Vega-Lite chart height in the feed footer so a single vis entry doesn't dominate the
/// feed while scrolling. Only the vega-lite renderer honors this.
const FEED_VISUALIZATION_HEIGHT = 180;
/// The height of the header of the table and the visualization above them, the panel of the console fills the rest
const TAB_HEADER_HEIGHT = 32;
/// The height of the plan in the Progress tab. The plan and its statistics are fetched while the tab is open.
export const FEED_PROFILE_HEIGHT = 240;

/// The result tabs of a script card. The tab strip lives in the script status bar and the panel of the
/// selected tab below it, so the row owns the selection through `useScriptCardTabs`.
export enum ScriptCardTab {
    ExecutionLog = 0,
    Table = 1,
    Visualization = 2,
    Progress = 3,
}

export interface ScriptCardTabProps {
    tab: ScriptCardTab;
    icon: string;
    description: string;
}

const SCRIPT_CARD_TAB_PROPS: Record<ScriptCardTab, ScriptCardTabProps> = {
    [ScriptCardTab.Progress]: {
        tab: ScriptCardTab.Progress,
        icon: `${icons}#pulse_24`,
        description: 'Query progress',
    },
    [ScriptCardTab.ExecutionLog]: {
        tab: ScriptCardTab.ExecutionLog,
        icon: `${icons}#log_24`,
        description: 'Execution log',
    },
    [ScriptCardTab.Table]: {
        tab: ScriptCardTab.Table,
        icon: `${icons}#table_24`,
        description: 'Query results',
    },
    [ScriptCardTab.Visualization]: {
        tab: ScriptCardTab.Visualization,
        icon: `${icons}#graph_24`,
        description: 'Visualization',
    },
};

export interface ScriptCardTabs {
    /// The usable tabs, in display order
    tabs: ScriptCardTabProps[];
    selectedTab: ScriptCardTab;
    selectTab: (tab: ScriptCardTab) => void;
}

/// Track the tabs of a script card. A query with structured progress (Trino) selects its progress
/// tab, which sits right of the log. A result that arrives switches to its table (or to its chart
/// when the script visualizes it), a result that goes away falls back to the progress or the log.
export function useScriptCardTabs(
    model: QueryModel | null,
    visualizeQuery: ResolvedVisualizeQuery | null,
): ScriptCardTabs {
    const queryState = model?.query ?? null;
    const { hasResult } = resultRowCount(model);
    const hasVisualization = hasResult && visualizeQuery != null && visualizeQuery.renderer !== 'table';
    const hasLog = queryState?.traceId != null;
    const hasProgress = hasQueryProgress(queryState);
    const fallbackTab = hasProgress ? ScriptCardTab.Progress : ScriptCardTab.ExecutionLog;

    const [selectedTab, selectTab] = React.useState<ScriptCardTab>(
        () => hasVisualization ? ScriptCardTab.Visualization
            : hasResult ? ScriptCardTab.Table
                : fallbackTab
    );

    const prevHasResult = React.useRef(hasResult);
    const prevHasVisualization = React.useRef(hasVisualization);
    const prevHasProgress = React.useRef(hasProgress);
    React.useEffect(() => {
        if (hasResult && !prevHasResult.current) {
            selectTab(hasVisualization ? ScriptCardTab.Visualization : ScriptCardTab.Table);
        } else if (!hasResult && prevHasResult.current) {
            selectTab(fallbackTab);
        } else if (hasVisualization && !prevHasVisualization.current) {
            // A chart for the shown result, e.g. written by the agent after it ran the query
            selectTab(ScriptCardTab.Visualization);
        } else if (hasProgress && !prevHasProgress.current && !hasResult) {
            // The first progress of a running query replaces the log
            selectTab(current => current === ScriptCardTab.ExecutionLog ? ScriptCardTab.Progress : current);
        }
        prevHasResult.current = hasResult;
        prevHasVisualization.current = hasVisualization;
        prevHasProgress.current = hasProgress;
    }, [hasResult, hasVisualization, hasProgress, fallbackTab]);

    // Only surface the tabs that are actually usable
    const tabs = React.useMemo(() => {
        const tabs: ScriptCardTabProps[] = [];
        if (hasLog) tabs.push(SCRIPT_CARD_TAB_PROPS[ScriptCardTab.ExecutionLog]);
        if (hasProgress) tabs.push(SCRIPT_CARD_TAB_PROPS[ScriptCardTab.Progress]);
        if (hasResult) tabs.push(SCRIPT_CARD_TAB_PROPS[ScriptCardTab.Table]);
        if (hasVisualization) tabs.push(SCRIPT_CARD_TAB_PROPS[ScriptCardTab.Visualization]);
        return tabs;
    }, [hasProgress, hasLog, hasResult, hasVisualization]);
    React.useEffect(() => {
        if (tabs.length > 0 && !tabs.some(t => t.tab === selectedTab)) {
            selectTab(tabs[0].tab);
        }
    }, [tabs, selectedTab]);

    return { tabs, selectedTab, selectTab };
}

interface ScriptCardTabStripProps {
    tabs: ScriptCardTabs;
    /// Is the result shown? A collapsed result selects none of the tabs.
    expanded?: boolean;
    /// Called after a tab was picked, e.g. to expand a collapsed result
    onSelect?: () => void;
}

/// The result tabs as a compact strip for the script status bar
export const ScriptCardTabStrip: React.FC<ScriptCardTabStripProps> = ({ tabs, expanded = true, onSelect }) => {
    if (tabs.tabs.length === 0) {
        return null;
    }
    return (
        <div className={styles.tab_strip} role="tablist" aria-label="Result views">
            {tabs.tabs.map(t => {
                const active = expanded && t.tab === tabs.selectedTab;
                return (
                    <button
                        key={t.tab}
                        type="button"
                        role="tab"
                        className={classNames(styles.tab, { [styles.tab_active]: active })}
                        aria-selected={active}
                        aria-label={t.description}
                        title={t.description}
                        data-tab={t.tab}
                        onClick={() => {
                            tabs.selectTab(t.tab);
                            onSelect?.();
                        }}
                    >
                        <svg width="14px" height="14px">
                            <use xlinkHref={t.icon} />
                        </svg>
                    </button>
                );
            })}
        </div>
    );
};

interface ScriptCardFooterProps {
    /// The latest query of the script
    model: QueryModel | null;
    visualizeQuery: ResolvedVisualizeQuery | null;
    /// The caption of the script, from the description of its statement, labels a KPI card instead of its column
    caption?: CardCaption | null;
    /// The tab to show, picked in the tab strip of the script status bar
    selectedTab: ScriptCardTab;
    /// Open the full result table, makes the header and the column names of the preview clickable
    onShowTable?: () => void;
    /// Open the chart over the page, a button in the header of the visualization
    onShowChart?: () => void;
    /// The table shows all rows in place with a scroller and the column plots, not only the first ones
    moreRows?: boolean;
    /// Show more rows in place, makes the row that counts the rows of the preview clickable. Without it, that row opens
    /// the full result table.
    onShowMoreRows?: () => void;
    /// Show only the first rows again
    onShowFewerRows?: () => void;
    /// The height of a panel that the result fills, e.g. the results of the console: the table shows all rows with
    /// the column plots, the chart and the log take the height. Without it, the heights of a script card.
    panelHeight?: number;
}

// Memoized, the card renders it with the props of its result only
export const ScriptCardFooter: React.FC<ScriptCardFooterProps> = React.memo(function ScriptCardFooter(props: ScriptCardFooterProps) {
    const model = props.model;
    const { totalRows } = resultRowCount(model);
    const queryTraceId = model?.query.traceId ?? null;

    // The visualization renders the full cloud (no feed row cap), so the header just shows the
    // total row count.
    const pointCountDetail = formatRowCountDetail(totalRows);
    const panelHeight = props.panelHeight;
    const bodyHeight = panelHeight == null ? null : Math.max(0, panelHeight - TAB_HEADER_HEIGHT);

    switch (props.selectedTab) {
        case ScriptCardTab.Progress: return model == null ? null : (
            <QueryProgressPanel query={model.query} showProfile profileHeight={FEED_PROFILE_HEIGHT} />
        );
        case ScriptCardTab.ExecutionLog: return (
            <TraceLogPanel
                traceId={queryTraceId}
                title="Execution Logs"
                maxRows={panelHeight == null ? FEED_LIMIT_LOG_ROWS : undefined}
            />
        );
        // The preview shows the first rows. More rows grow the card in place: the rows scroll below the column plots, the
        // full result table opens from the header.
        case ScriptCardTab.Table: return model == null ? null : bodyHeight != null ? (
            <>
                <QueryResultHeader model={model} />
                <QueryResultView
                    model={model}
                    columnHeader={TableColumnHeader.WithColumnPlots}
                    fitHeight
                    maxHeight={bodyHeight}
                    compact
                />
            </>
        ) : (
            <>
                <QueryResultHeader
                    model={model}
                    maxRows={props.moreRows ? undefined : FEED_LIMIT_RESULT_ROWS}
                    onShowTable={props.onShowTable}
                />
                <QueryResultView
                    model={model}
                    maxRows={props.moreRows ? undefined : FEED_LIMIT_RESULT_ROWS}
                    columnHeader={props.moreRows ? TableColumnHeader.WithColumnPlots : TableColumnHeader.OnlyColumnName}
                    onShowTable={props.onShowTable}
                    onShowMoreRows={props.onShowMoreRows}
                    onShowFewerRows={props.moreRows ? props.onShowFewerRows : undefined}
                    fitHeight={props.moreRows}
                    maxHeight={props.moreRows ? FEED_MORE_ROWS_TABLE_HEIGHT : undefined}
                    compact
                />
            </>
        );
        case ScriptCardTab.Visualization: return (
            <div className={styles.visualization_tab}>
                <TabHeader
                    title="Visualization"
                    detail={pointCountDetail}
                    actions={model != null ? (
                        <>
                            {props.visualizeQuery?.renderer === 'vegalite' && (
                                <ChartDownloadButton model={model} spec={props.visualizeQuery.vegaLiteSpec} highlight={props.visualizeQuery.highlightColumn} />
                            )}
                            {props.onShowChart != null && (
                                <IconButton variant={ButtonVariant.Invisible} size={ButtonSize.Small} aria-label="Expand chart"
                                    data-testid="feed-entry-expand-chart" onClick={props.onShowChart}>
                                    <ScreenFullIcon size={16} />
                                </IconButton>
                            )}
                        </>
                    ) : undefined}
                />
                {model != null && (
                    <div className={styles.visualization_body}>
                        {/* The chart shows its skeleton while the sidebar is dragged, it lays out once after the drag */}
                        <Deferred immediate fallback={<Skeleton />}>
                            <VisualizationDispatch
                                model={model}
                                visualizeQuery={props.visualizeQuery}
                                caption={props.caption}
                                height={bodyHeight ?? FEED_VISUALIZATION_HEIGHT}
                            />
                        </Deferred>
                    </div>
                )}
            </div>
        );
    }
});
