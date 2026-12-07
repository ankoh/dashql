import type { Spec as VegaSpec } from 'vega';
import type { Config, TopLevelSpec } from 'vega-lite';
import type { EmbedOptions } from 'vega-embed';

import {
    CHART_FALLBACK_FONT,
    createChartConfig,
    LIGHT_CHART_COLORS,
    withChartLook,
    withCrosshair,
    withViewEncodings,
    type ChartColors,
} from '@akohn/dashql/platform/workbook/chart_config';
import { withEmphasis } from '@akohn/dashql/platform/workbook/chart_emphasis';

import type { ColorScheme } from '../theme/color_scheme.js';

import './vegalite_tooltip.css';

export type { ChartColors };

/// The categorical colors of series in the order they are assigned, as chart color tokens of the app.
/// The tokens default to the base colors in @akohn/dashql-react/styles/tokens.css, flavors override them.
/// Adjacent colors stay apart, also for color-blind readers, `chart_palette.test.ts` checks the theme and the flavors.
export const CATEGORICAL_COLOR_TOKENS = [
    '--chart_color_1',
    '--chart_color_2',
    '--chart_color_3',
    '--chart_color_4',
    '--chart_color_5',
    '--chart_color_6',
    '--chart_color_7',
    '--chart_color_8',
] as const;

/// The fallbacks of the color tokens, used when a token is not defined, e.g. outside of the app styles.
/// They are the light colors of the theme.
const TOKEN_FALLBACKS: Record<string, string> = {
    ...Object.fromEntries(CATEGORICAL_COLOR_TOKENS.map((token, i) => [token, LIGHT_CHART_COLORS.categorical[i]])),
    '--chart_accent': LIGHT_CHART_COLORS.primary,
    '--chart_muted': LIGHT_CHART_COLORS.muted,
    '--color_danger_fg': LIGHT_CHART_COLORS.critical,
    '--color_border_muted': LIGHT_CHART_COLORS.grid,
    '--color_neutral_fg': LIGHT_CHART_COLORS.label,
    '--color_fg_muted': LIGHT_CHART_COLORS.title,
    '--color_fg': LIGHT_CHART_COLORS.text,
    '--color_bg_card': LIGHT_CHART_COLORS.surface,
};

/// Resolve color tokens of the app to rgb values.
/// The tokens may reference other variables, calc() and light-dark(), which the canvas renderer of Vega cannot
/// resolve. They resolve in the color scheme of the document, or in the given one.
function resolveColorTokens(tokens: readonly string[], scheme?: ColorScheme): Map<string, string> {
    const resolved = new Map<string, string>();
    const rootStyle = getComputedStyle(document.documentElement);
    const probe = document.createElement('span');
    probe.style.display = 'none';
    if (scheme !== undefined) {
        probe.style.colorScheme = scheme;
    }
    document.body.appendChild(probe);
    try {
        for (const token of tokens) {
            if (rootStyle.getPropertyValue(token).trim() === '') {
                resolved.set(token, TOKEN_FALLBACKS[token]);
                continue;
            }
            probe.style.color = `var(${token})`;
            resolved.set(token, getComputedStyle(probe).color);
        }
    } finally {
        probe.remove();
    }
    return resolved;
}

/// The chart colors of the current app styles, in the color scheme of the document or in the given one.
/// Charts drawn on a canvas resolve them again when the color scheme changes, see useColorScheme.
export function resolveChartColors(scheme?: ColorScheme): ChartColors {
    const tokens = [...CATEGORICAL_COLOR_TOKENS, ...Object.keys(TOKEN_FALLBACKS)];
    const colors = resolveColorTokens([...new Set(tokens)], scheme);
    return {
        categorical: CATEGORICAL_COLOR_TOKENS.map(token => colors.get(token)!),
        primary: colors.get('--chart_accent')!,
        muted: colors.get('--chart_muted')!,
        critical: colors.get('--color_danger_fg')!,
        grid: colors.get('--color_border_muted')!,
        label: colors.get('--color_neutral_fg')!,
        title: colors.get('--color_fg_muted')!,
        text: colors.get('--color_fg')!,
        surface: colors.get('--color_bg_card')!,
    };
}

/// The font of the app, a theme token that the app flavor may override
function resolveFont(): string {
    const family = getComputedStyle(document.documentElement).getPropertyValue('--font_family').trim();
    return family === '' ? CHART_FALLBACK_FONT : `${family}, ${CHART_FALLBACK_FONT}`;
}

/// The Vega-Lite config of all charts of the app: recessive axes and grids, thin marks, bars with a rounded data end.
export function createVegaLiteConfig(colors: ChartColors): Config {
    return createChartConfig(colors, resolveFont());
}

/// The Vega-Lite config of chart previews in small boxes, e.g. on the dataflow canvas: the config of all charts with
/// smaller text and marks, fewer ticks and horizontal labels on the x axis.
export function createVegaLitePreviewConfig(colors: ChartColors): Config {
    const base = createVegaLiteConfig(colors);
    return {
        ...base,
        line: { ...base.line, strokeWidth: 1.5 },
        point: { ...base.point, size: 24, strokeWidth: 1 },
        text: { ...base.text, fontSize: 9 },
        axis: {
            ...base.axis,
            labelFontSize: 8,
            labelPadding: 3,
            labelLimit: 64,
            tickCount: 4,
            titleFontSize: 9,
            titlePadding: 4,
        },
        axisX: { ...base.axisX, labelAngle: 0 },
        legend: { ...base.legend, labelFontSize: 8, titleFontSize: 9, symbolSize: 32 },
        header: { ...base.header, labelFontSize: 9, titleFontSize: 9 },
        title: { ...base.title, fontSize: 10, offset: 4 },
    };
}

/// The spec of a chart of the app over its rows: the look of the charts, a crosshair with the values of every series at
/// the x of the pointer for a line or an area over time, and the emphasis that grays the series or the bars that the
/// boolean column `highlight` doesn't mark. `VegaLiteView` sizes it.
export function chartViewSpec(spec: TopLevelSpec, rows: readonly Record<string, unknown>[], highlight: string | null, colors: ChartColors): TopLevelSpec {
    return withEmphasis(withViewEncodings(withCrosshair(withChartLook(spec, colors), rows)), rows, highlight, colors);
}

/// The name of the theme of the Vega tooltips, styled by the class dashql-theme
export const VEGA_TOOLTIP_THEME = 'dashql';

/// The patch of the compiled spec of every chart of the app
export function patchChartSpec(spec: VegaSpec): VegaSpec {
    return withHoverMarks(withoutWindowResize(spec));
}

/// The embed options of all charts of the app.
/// The canvas renderer draws many marks fast, the expression interpreter avoids the eval that CSP forbids. The config
/// is the one of all charts by default, a patch of the compiled spec starts with `patchChartSpec`. The view runs the
/// hover encodings of marks, `withHoverMarks`.
export function createEmbedOptions(
    colors: ChartColors,
    expressionInterpreter: EmbedOptions['expr'],
    config: Config = createVegaLiteConfig(colors),
    patch: (spec: VegaSpec) => VegaSpec = patchChartSpec,
): EmbedOptions {
    return {
        actions: false,
        renderer: 'canvas',
        ast: true,
        expr: expressionInterpreter,
        config,
        tooltip: { theme: VEGA_TOOLTIP_THEME },
        logLevel: VEGA_LOG_LEVEL_ERROR,
        hover: true,
        patch,
    };
}

/// The fill opacity of a bar under the pointer, the bar lightens
const HOVER_BAR_FILL_OPACITY = 0.75;
/// The size of the target of a point, the area of a circle 24px across
const POINT_TARGET_SIZE = Math.round(Math.PI * 12 * 12);
/// The suffix of the name of the target of the points of a mark
const POINT_TARGET_SUFFIX = '_target';

/// A mark of a compiled spec as this patch reads it
interface PatchedMark {
    type?: string;
    name?: string;
    style?: string | string[];
    from?: unknown;
    marks?: PatchedMark[];
    encode?: { update?: Record<string, unknown>; hover?: Record<string, unknown> };
    [key: string]: unknown;
}

function hasStyle(mark: PatchedMark, styles: readonly string[]): boolean {
    const style = Array.isArray(mark.style) ? mark.style : mark.style != null ? [mark.style] : [];
    return style.some(name => styles.includes(name));
}

/// The marks with hover: a bar lightens under the pointer, the update restores it. A point gets a transparent target
/// 24px across above it with its tooltip, the pointer doesn't have to land on the dot of 8px. The target reads the
/// rows of the points, a selection of a point on it selects the row.
function withHoverMarkList(marks: PatchedMark[]): PatchedMark[] {
    let changed = false;
    const out: PatchedMark[] = [];
    for (const mark of marks) {
        let next = mark;
        if (mark.type === 'group' && Array.isArray(mark.marks)) {
            const inner = withHoverMarkList(mark.marks);
            if (inner !== mark.marks) next = { ...mark, marks: inner };
        }
        const update = mark.encode?.update;
        if (mark.type === 'rect' && hasStyle(mark, ['bar']) && update != null && update.fillOpacity == null && mark.encode?.hover == null) {
            next = { ...mark, encode: { ...mark.encode, update: { ...update, fillOpacity: { value: 1 } }, hover: { fillOpacity: { value: HOVER_BAR_FILL_OPACITY } } } };
        }
        out.push(next);
        if (next !== mark) changed = true;
        if (mark.type === 'symbol' && hasStyle(mark, ['point', 'circle', 'square']) && update?.tooltip != null && mark.name != null) {
            out.push({
                type: 'symbol',
                name: `${mark.name}${POINT_TARGET_SUFFIX}`,
                from: mark.from,
                aria: false,
                encode: { update: { x: update.x, y: update.y, size: { value: POINT_TARGET_SIZE }, fill: { value: 'transparent' }, tooltip: update.tooltip } },
            });
            changed = true;
        }
    }
    return changed ? out : marks;
}

/// Hover for the marks of a compiled spec, in its groups too: see `withHoverMarkList`
export function withHoverMarks(spec: VegaSpec): VegaSpec {
    const marks = spec.marks as PatchedMark[] | undefined;
    if (marks == null) return spec;
    const next = withHoverMarkList(marks);
    return next === marks ? spec : { ...spec, marks: next as VegaSpec['marks'] };
}

/// The event of the window that Vega-Lite updates a size of `container` on, next to `container:resize`
const WINDOW_RESIZE = 'window:resize';

/// Drops `window:resize` from the updates of the signals of a compiled spec. Vega-Lite fits a size of `container` on it
/// for Vega before 6.4, and on `container:resize`, the resize observer of the container, which sees every change of the
/// size of the chart. Every step of a resize of the window ran every chart, also the hidden ones of a suspended render
/// schedule (`Deferred`), whose containers keep their size.
export function withoutWindowResize(spec: VegaSpec): VegaSpec {
    if (spec.signals == null) return spec;
    return {
        ...spec,
        signals: spec.signals.map(signal => {
            if (!('on' in signal) || signal.on == null) return signal;
            const on = signal.on.filter(update => update.events !== WINDOW_RESIZE);
            return on.length === signal.on.length ? signal : { ...signal, on };
        }),
    };
}

/// The Vega log level that only logs errors (vega.Error).
/// Charts are embedded with empty datasets and filled by updates, and windows can be empty,
/// on empty data the extent transforms warn "Infinite extent" for every scale.
export const VEGA_LOG_LEVEL_ERROR = 1;
