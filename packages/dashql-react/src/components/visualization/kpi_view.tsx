import * as React from 'react';

import { buffers } from '@akohn/dashql';
import type { CardCaption } from '@akohn/dashql/platform/workbook/script_types';
import { formatKpiChange, kpiBase, KPI_CARD_ROWS, readKpi, type KpiReading } from '@akohn/dashql/platform/workbook/kpi_reading';
import type { QueryModel } from '../../models/query_model.js';
import * as styles from './kpi_view.module.css';
import { CardPlaceholder } from '../card_placeholder.js';
import { useObservedSize } from '../size_observer.js';
import { ResultRowsPlaceholder, useResultRows } from './result_rows.js';
import { CappedRows } from './capped_rows.js';
import { useLogger } from '../../logger.js';

type KpiSpec = buffers.visualization.KpiSpecT;

export interface KpiViewProps {
    /// The query: the value of the last row of its result is the figure, the last rows the chart behind it
    model: QueryModel | null;
    spec: KpiSpec | null;
    /// The caption of the card: its title is the label instead of the name of the value column, its subtitle the
    /// window of the value, e.g. "Last 28 days"
    caption?: CardCaption | null;
}

/// The chart starts at this share of the height of the card, below the value, like the background charts of Grafana
/// and Kibana: the text overlaps the top of the chart at most
const CHART_TOP_SHARE = 0.45;
/// The chart keeps at least the top of the card for the label
const CHART_TOP_MIN = 30;
/// The chart keeps the bottom of the card for the labels of its x axis
const CHART_BOTTOM = 20;
/// The inset of the labels of the axes from the edges of the card
const LABEL_INSET = 8;
/// The labels of the right edge keep clear of the resize handle of a card
const LABEL_INSET_RIGHT = 20;
/// The gap between the bars
const BAR_GAP = 2;
/// The radius of the corners at the end of a bar, the end away from zero, like the bars of the charts of DashQL
const BAR_RADIUS = 4;
/// The radius of the dot of the current value at the end of the line, a ring of the card around it
const END_RADIUS = 3.5;
/// The line ends this far from the right edge, the dot and its ring fit into the card
const END_INSET = END_RADIUS + 2.5;

/// A bar of the chart in pixels
interface Bar {
    x: number;
    y: number;
    width: number;
    height: number;
    /// Does the bar fall below zero? Its end is at the bottom then.
    down: boolean;
}

/// The path of a bar with round corners at its end and square corners at zero
function barPath(bar: Bar): string {
    const { x, y, width, height } = bar;
    const r = Math.min(BAR_RADIUS, width / 2, height);
    const right = x + width;
    const bottom = y + height;
    if (r <= 0) return `M${x},${y}H${right}V${bottom}H${x}Z`;
    if (bar.down) {
        return `M${x},${y}H${right}V${bottom - r}A${r},${r} 0 0 1 ${right - r},${bottom}H${x + r}A${r},${r} 0 0 1 ${x},${bottom - r}Z`;
    }
    return `M${x},${bottom}V${y + r}A${r},${r} 0 0 1 ${x + r},${y}H${right - r}A${r},${r} 0 0 1 ${right},${y + r}V${bottom}Z`;
}

/// The chart of a KPI card in pixels across the full width of the card: the line and its area or the bars, the lines
/// of the smallest and the largest value
interface ChartLayout {
    line: string | null;
    area: string | null;
    /// The current value at the end of the line
    end: { x: number; y: number } | null;
    bars: Bar[];
    top: number;
    bottom: number;
}

function layoutChart(reading: KpiReading, width: number, height: number): ChartLayout | null {
    const points = reading.points;
    const top = Math.max(CHART_TOP_MIN, Math.round(height * CHART_TOP_SHARE));
    const bottom = height - CHART_BOTTOM;
    if (reading.chart == null || points.length < 2 || width < 40 || bottom - top < 12) return null;
    const yOf = (y: number) => top + (1 - y) * (bottom - top);
    if (reading.chart === 'bar') {
        // A band per row, the bar fills it but the gap
        const band = width / points.length;
        const gap = band > 3 * BAR_GAP ? BAR_GAP : 0;
        const base = yOf(reading.zero);
        const bars = points.map(([, y], i) => {
            const end = yOf(y);
            return { x: i * band, y: Math.min(base, end), width: Math.max(band - gap, 0.5), height: Math.max(Math.abs(end - base), 1), down: end > base };
        });
        return { line: null, area: null, end: null, bars, top, bottom };
    }
    const xOf = (x: number) => x * (width - END_INSET);
    const coordinates = points.map(([x, y]) => `${xOf(x).toFixed(1)},${yOf(y).toFixed(1)}`);
    const line = `M${coordinates.join('L')}`;
    const [lastX, lastY] = points[points.length - 1];
    const end = { x: xOf(lastX), y: yOf(lastY) };
    const area = `${line}L${end.x.toFixed(1)},${height}L0,${height}Z`;
    return { line, area, end, bars: [], top, bottom };
}

/// The chart behind the value: a line and area or bars in a tint of the accent across the full width of the lower part
/// of the card, the current value in the accent itself, a dot at the end of the line or the last bar. The labels of the
/// axes are inset at the edges.
function KpiChart(props: { reading: KpiReading; width: number; height: number }): React.ReactElement | null {
    const gradient = React.useId();
    const layout = layoutChart(props.reading, props.width, props.height);
    const axis = props.reading.axis;
    if (layout == null) return null;
    const right = props.width - LABEL_INSET;
    const xLabelY = props.height - 7;
    return (
        <svg className={styles.chart} width={props.width} height={props.height} aria-hidden="true" data-testid="kpi-chart">
            <defs>
                <linearGradient id={gradient} x1="0" y1={layout.top} x2="0" y2={props.height} gradientUnits="userSpaceOnUse">
                    <stop offset="0" className={styles.area_top} />
                    <stop offset="1" className={styles.area_bottom} />
                </linearGradient>
            </defs>
            <line className={styles.rule} x1={0} x2={props.width} y1={layout.top} y2={layout.top} />
            <line className={styles.rule} x1={0} x2={props.width} y1={layout.bottom} y2={layout.bottom} />
            {layout.area != null && <path d={layout.area} fill={`url(#${gradient})`} />}
            {layout.line != null && <path className={styles.line} d={layout.line} />}
            {layout.end != null && <circle className={styles.end} cx={layout.end.x} cy={layout.end.y} r={END_RADIUS} data-testid="kpi-chart-end" />}
            {layout.bars.map((bar, i) => (
                <path
                    key={i}
                    className={i === layout.bars.length - 1 ? styles.bar_last : styles.bar}
                    d={barPath(bar)}
                />
            ))}
            {axis != null && (
                <g className={styles.axis}>
                    <text x={right} y={layout.top - 4} textAnchor="end">{axis.yMax}</text>
                    {axis.yMin != null && <text x={right} y={layout.bottom - 4} textAnchor="end">{axis.yMin}</text>}
                    {axis.xFirst != null && <text x={LABEL_INSET} y={xLabelY}>{axis.xFirst}</text>}
                    {axis.xLast != null && <text x={props.width - LABEL_INSET_RIGHT} y={xLabelY} textAnchor="end">{axis.xLast}</text>}
                </g>
            )}
        </svg>
    );
}

/// A KPI card: the value of the last row of the result, large, with its change and a chart of the value across the
/// rows behind it. A result of one row shows only the value. The card reads the last rows of the result, at most
/// `KPI_CARD_ROWS`.
export function KpiView(props: KpiViewProps): React.ReactElement {
    const logger = useLogger();
    const rootRef = React.useRef<HTMLDivElement>(null);
    const size = useObservedSize(rootRef);
    const resultRows = useResultRows(props.model, 'last', KPI_CARD_ROWS, false);
    const { table, rows } = resultRows;

    const reading = React.useMemo(() => {
        if (props.spec == null || table == null) return null;
        try {
            return readKpi(table, props.spec);
        } catch (e) {
            logger.error('cannot read the KPI of a result', { error: String(e) }, 'kpi_view');
            return null;
        }
    }, [props.spec, table, logger]);

    if (props.spec == null) {
        return <CardPlaceholder message="No visualization available" />;
    }
    if (table == null) {
        return <ResultRowsPlaceholder query={props.model?.query ?? null} rows={resultRows} />;
    }
    if (reading == null) {
        return <CardPlaceholder message="No visualization available" />;
    }
    if (reading.missing != null) {
        return <CardPlaceholder message={reading.missing} />;
    }
    // The arrow tells the direction, the tone whether the change is good, so the color is not the only sign
    const arrow = reading.change == null || reading.change === 0 ? '' : reading.change > 0 ? '▲ ' : '▼ ';
    const base = kpiBase(props.spec) ?? 'the previous row';
    const baseValue = reading.baseValue == null ? '' : ` (${reading.baseValue})`;
    return (
        <div className={styles.root} ref={rootRef} data-testid="kpi-view">
            {size != null && <KpiChart reading={reading} width={size.width} height={size.height} />}
            {rows > table.numRows && <CappedRows className={styles.capped} part="last" shown={table.numRows} rows={rows} />}
            <div className={styles.content}>
                <div className={styles.label} data-testid="kpi-label">
                    {props.caption?.title ?? reading.label}
                    {props.caption?.subtitle != null && <span className={styles.window} data-testid="kpi-window"> · {props.caption.subtitle}</span>}
                </div>
                <div className={styles.value} data-testid="kpi-value">{reading.value ?? '–'}</div>
                {reading.change != null && (
                    <div className={styles.change_row} title={`Change against ${base}${baseValue}`}>
                        <span className={styles.change} data-tone={reading.tone} data-testid="kpi-change">
                            {arrow}{formatKpiChange(reading.change)}
                        </span>
                        {reading.versus != null && <span className={styles.versus} data-testid="kpi-versus">vs {reading.versus}</span>}
                    </div>
                )}
            </div>
        </div>
    );
}
