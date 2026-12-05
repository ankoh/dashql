// The charts of the `@vis vegalite` tags of scripts: the theme that the app and `dashql vis` render them with, and the
// checks of a spec against the result of its query. Only the types of Vega-Lite, the callers load its compiler.
import type { Config, TopLevelSpec } from 'vega-lite';

import { stringifyError } from '../logger/logger.js';
import { DAY_MS, isObject, markType, SMALL_FORMAT } from './chart_common.js';
import { withEmphasis } from './chart_emphasis.js';

/// The colors of the app that charts use, resolved to values that a renderer understands. A color has one job: tell
/// series apart (categorical), mark the value that matters (primary, the accent), recede (muted), show an amount or the
/// side of a midpoint (the ColorBrewer schemes of `CHART_SCHEMES`). `withChartLook` gives the color scale of a chart the
/// colors of its job, whatever colors the spec names.
export interface ChartColors {
    /// The colors of series in the order they are assigned
    categorical: string[];
    /// The accent: the color of a single series, of a KPI card and of a highlighted series
    primary: string;
    /// The gray of what recedes: the series that a chart doesn't emphasize (`withEmphasis`)
    muted: string;
    /// The color of failures
    critical: string;
    /// The color of grid lines
    grid: string;
    /// The color of axis labels and legends
    label: string;
    /// The color of titles and reference lines
    title: string;
    /// The color of text in marks
    text: string;
    /// The color of the surface below the chart, the outline of points
    surface: string;
}

/// The light colors of the theme, the base colors of @akohn/dashql-react/styles/tokens.css. The app resolves the tokens
/// of its flavor and falls back to these, images of charts take them in both color schemes.
/// Every categorical color has a hue of its own, and the order keeps adjacent colors apart: an OKLab ΔE×100 of at least
/// 8 under a simulated protanopia, deuteranopia and tritanopia and of at least 15 for normal vision, checked by
/// `chart_palette.test.ts` of @akohn/dashql-react for the light and the dark colors of the theme and of every flavor.
export const LIGHT_CHART_COLORS: ChartColors = {
    categorical: ['#1f7aea', '#e16f24', '#8250df', '#1a7f37', '#e85aad', '#bf8700', '#04a3aa', '#953800'],
    primary: '#1f7aea',
    muted: '#8c959f',
    critical: '#cf222e',
    grid: '#eaeef2',
    label: '#6e7781',
    title: '#57606a',
    text: '#24292f',
    surface: '#ffffff',
};

/// The opacity of the fill of areas below their line, a wash
const AREA_FILL_OPACITY = 0.1;

/// The schemes of Vega that a color scale may name, by its job, the first one is the default. An amount takes a
/// ColorBrewer scheme of one hue, the side of a midpoint a ColorBrewer scheme of two hues around a gray middle. Every
/// scheme stays legible on the light and the dark card and for color-blind readers, `chart_palette.test.ts` of
/// @akohn/dashql-react checks them. No scheme for series: the categorical colors of the theme keep the color of a
/// series the same on every card.
export const CHART_SCHEMES = {
    sequential: ['blues', 'teals', 'purples'],
    diverging: ['redblue', 'purpleorange'],
} as const;

/// The part of a scheme that a job reads in a color scheme of the app. An amount from little to much: more is darker on
/// the light card and lighter on the dark one; ordered categories skip the end that fades into the card. The sides of a
/// midpoint skip the darkest ends on the dark card.
export const SCHEME_EXTENTS = {
    ramp: { light: [0, 1], dark: [1, 0] },
    ordinal: { light: [0.4, 1], dark: [0.75, 0.1] },
    diverging: { light: [0, 1], dark: [0.1, 0.9] },
} as const;

/// Is a color dark, the surface of the dark color scheme? A hex color or an `rgb()` of the computed style.
function isDarkColor(color: string): boolean {
    const hex = /^#([0-9a-f]{6})$/i.exec(color);
    const rgb = hex != null
        ? [0, 2, 4].map(i => parseInt(hex[1].slice(i, i + 2), 16))
        : (/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(color) ?? []).slice(1).map(Number);
    if (rgb.length !== 3) return false;
    const [r, g, b] = rgb.map(channel => channel / 255);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.4;
}

/// The part of a scheme that a job reads in the color scheme of a surface
function jobExtent(job: keyof typeof SCHEME_EXTENTS, surface: string): number[] {
    return [...SCHEME_EXTENTS[job][isDarkColor(surface) ? 'dark' : 'light']];
}

/// A scheme of Vega for a job in the color scheme of a surface, as the scheme of a scale
function jobScheme(name: string, job: keyof typeof SCHEME_EXTENTS, surface: string): { name: string; extent: number[] } {
    return { name, extent: jobExtent(job, surface) };
}

/// A scheme of Vega for a job in the color scheme of a surface, as a named range of the config
function jobRange(name: string, job: keyof typeof SCHEME_EXTENTS, surface: string): { scheme: string; extent: number[] } {
    return { scheme: name, extent: jobExtent(job, surface) };
}

/// The fallback fonts of charts behind the font of the app
export const CHART_FALLBACK_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

/// The format types of the numbers of charts, the functions of Vega expressions that the callers register with
/// `vega.expressionFunction` before they parse a chart. A number of a tooltip, a text or a legend is written in full,
/// shares of a normalized stack as percentages. The labels of a quantitative axis are in one style: in full when the
/// domain of the axis stays below ten thousand, compact when it reaches it (`0, 5K, 10K, 15K`), see `withChartLook`.
const CHART_NUMBER_FORMAT = 'dashqlNumber';
const CHART_SHARE_FORMAT = 'dashqlShare';
const CHART_AXIS_FORMAT = 'dashqlAxis';
const CHART_TIME_FORMAT = 'dashqlTime';

const SHARE_FORMAT = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });
const WHOLE_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const FRACTION_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const AXIS_COMPACT_FORMAT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
/// The magnitude from which an axis writes its numbers compact
const AXIS_COMPACT_FROM = 10_000;

/// A number in full: whole from a thousand on, two decimals below, three significant digits of a fraction
export function formatChartNumber(value: number): string {
    const magnitude = Math.abs(value);
    if (magnitude >= 1000) return WHOLE_FORMAT.format(value);
    if (magnitude > 0 && magnitude < 1) return SMALL_FORMAT.format(value);
    return FRACTION_FORMAT.format(value);
}

/// A label of a quantitative axis: compact when the domain of the axis reaches ten thousand, in full otherwise. An axis
/// whose scale the label can't find gets an empty domain, its labels are in full.
export function formatAxisNumber(value: number, domain: readonly unknown[]): string {
    const reach = domain.reduce<number>((max, end) => typeof end === 'number' ? Math.max(max, Math.abs(end)) : max, 0);
    return reach >= AXIS_COMPACT_FROM ? AXIS_COMPACT_FORMAT.format(value) : formatChartNumber(value);
}

/// The format of the labels of a time axis by the span of its domain, one format for all its labels: times within a
/// day, days with times within a week, days within a year, months within ten years, years beyond. Vega writes the
/// labels of a time axis in the format of their own step otherwise, `Oct 25, November, Nov 08`.
function timeAxisFormat(span: number, utc: boolean): Intl.DateTimeFormat {
    const options: Intl.DateTimeFormatOptions = utc ? { timeZone: 'UTC' } : {};
    if (span <= DAY_MS) Object.assign(options, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    else if (span <= 7 * DAY_MS) Object.assign(options, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    else if (span <= 366 * DAY_MS) Object.assign(options, { month: 'short', day: 'numeric' });
    else if (span <= 10 * 366 * DAY_MS) Object.assign(options, { month: 'short', year: 'numeric' });
    else Object.assign(options, { year: 'numeric' });
    return new Intl.DateTimeFormat('en-US', options);
}

/// A label of a time axis in the format of the span of its domain. The domain of a time scale holds dates, an axis
/// whose scale the label can't find gets an empty domain and the format of days.
export function formatTimeAxis(value: number | Date, domain: readonly unknown[], utc: boolean): string {
    const ends = domain.map(end => end instanceof Date ? end.getTime() : end).filter((end): end is number => typeof end === 'number');
    const span = ends.length === 2 ? Math.abs(ends[1] - ends[0]) : 30 * DAY_MS;
    return timeAxisFormat(span, utc).format(value);
}

/// A value of a chart in a format, a missing value stays undefined, e.g. a series that a crosshair finds no value of,
/// the tooltip then leaves it out
function formatChartValue(format: (value: number) => string): (value: unknown) => string | undefined {
    return value => value == null ? undefined : typeof value === 'number' && Number.isFinite(value) ? format(value) : String(value);
}

/// The functions of the format types by their names
export const CHART_FORMAT_FUNCTIONS: Record<string, (value: unknown, ...args: unknown[]) => string | undefined> = {
    [CHART_NUMBER_FORMAT]: formatChartValue(formatChartNumber),
    [CHART_SHARE_FORMAT]: formatChartValue(value => SHARE_FORMAT.format(value)),
    [CHART_AXIS_FORMAT]: (value, domain) => formatChartValue(number => formatAxisNumber(number, Array.isArray(domain) ? domain : []))(value),
    [CHART_TIME_FORMAT]: (value, domain, utc) => value instanceof Date || typeof value === 'number'
        ? formatTimeAxis(value, Array.isArray(domain) ? domain : [], utc === true)
        : value == null ? undefined : String(value),
};

/// The Vega-Lite config of all charts of the app: recessive axes and grids, thin marks, bars with a rounded data end,
/// areas as a wash under their line, numbers in full
export function createChartConfig(colors: ChartColors, font: string): Config {
    return {
        background: 'transparent',
        font,
        padding: 0,
        // A number without a format of its own, in an axis, a legend, a text or a tooltip
        customFormatTypes: true,
        numberFormatType: CHART_NUMBER_FORMAT,
        normalizedNumberFormatType: CHART_SHARE_FORMAT,
        view: { stroke: null },
        // The colors of every job of a color scale: series, ordered categories, amounts and the sides of a midpoint
        range: {
            category: colors.categorical,
            ordinal: jobRange(CHART_SCHEMES.sequential[0], 'ordinal', colors.surface),
            ramp: jobRange(CHART_SCHEMES.sequential[0], 'ramp', colors.surface),
            heatmap: jobRange(CHART_SCHEMES.sequential[0], 'ramp', colors.surface),
            diverging: jobRange(CHART_SCHEMES.diverging[0], 'diverging', colors.surface),
        },
        // Air between the bars of a band, Vega-Lite can't cap the width of a bar
        scale: { barBandPaddingInner: 0.3 },
        mark: { color: colors.primary },
        // The data end of a bar is rounded, the baseline square; the bars of a histogram keep a 1px gap
        bar: { cornerRadiusEnd: 4, binSpacing: 1, continuousBandSize: 2 },
        line: { strokeWidth: 2, strokeCap: 'round', strokeJoin: 'round' },
        area: { line: true, fillOpacity: AREA_FILL_OPACITY },
        point: { filled: true, size: 50, stroke: colors.surface, strokeWidth: 2, opacity: 1 },
        rule: { color: colors.title, strokeWidth: 1 },
        tick: { thickness: 2 },
        text: { color: colors.text, fontSize: 11 },
        axis: {
            domain: false,
            ticks: false,
            grid: true,
            gridColor: colors.grid,
            gridWidth: 1,
            labelColor: colors.label,
            labelFontSize: 10,
            labelPadding: 6,
            titleColor: colors.title,
            titleFontSize: 11,
            titleFontWeight: 500,
            titlePadding: 8,
        },
        // Labels keep a gap, a label that would come closer to its neighbor is left out
        axisX: { grid: false, labelFlush: true, labelOverlap: true, labelSeparation: 8 },
        axisBand: { grid: false },
        legend: {
            labelColor: colors.label,
            labelFontSize: 11,
            titleColor: colors.title,
            titleFontSize: 11,
            titleFontWeight: 500,
            symbolSize: 64,
            symbolStrokeWidth: 0,
        },
        header: { labelColor: colors.title, titleColor: colors.title, labelFontSize: 11, titleFontSize: 11 },
        title: { color: colors.text, fontSize: 13, fontWeight: 600, anchor: 'start', offset: 8 },
    };
}

/// The size of a chart image in CSS pixels, the image has `scale` times as many pixels
export const CHART_IMAGE_WIDTH = 800;
export const CHART_IMAGE_HEIGHT = 500;
export const CHART_IMAGE_SCALE = 2;
/// The background of chart images, the images take the light colors of the theme in both color schemes
export const CHART_IMAGE_BACKGROUND = '#ffffff';
/// The margin of chart images in CSS pixels, the charts of the app have none and touch the edges of the image
export const CHART_IMAGE_PADDING = 16;

/// The spec of a chart image: the rows as its data, the size of the image, fitted with its padding, and the emphasis of
/// the boolean column `highlight`, the `highlight` arg of the tag of the chart
export function chartImageSpec(
    spec: TopLevelSpec,
    rows: readonly object[],
    width: number,
    height: number,
    colors: ChartColors = LIGHT_CHART_COLORS,
    highlight: string | null = null,
): TopLevelSpec {
    const sized = {
        ...withViewEncodings(withChartLook(spec, colors)),
        data: { values: rows },
        width,
        height,
        autosize: { type: 'fit', contains: 'padding' },
    } as TopLevelSpec;
    return withEmphasis(sized, rows as readonly Record<string, unknown>[], highlight, colors);
}

/// The config of chart images: the config of the charts with a white background and a margin
export function chartImageConfig(config: Config): Config {
    return { ...config, background: CHART_IMAGE_BACKGROUND, padding: CHART_IMAGE_PADDING };
}

/// The keys of a Vega-Lite spec that hold the views it composes
const VIEW_LIST_KEYS = ['layer', 'concat', 'hconcat', 'vconcat'];

/// Give every view with a mark an encoding, an empty one if it has none.
///
/// This works around a bug of Vega-Lite (seen in 6.5.0): `getPointOverlay` decides whether line, area and trail
/// marks get a point overlay and reads `encoding.shape` without checking for an encoding. When neither the mark
/// nor the config sets `point`, compiling a view without an encoding throws
/// "Cannot read properties of undefined (reading 'shape')". Bars and the other marks never reach that code.
///
/// The chart builder creates such views: a new chart is `{ mark: 'bar' }` without fields, switching its mark gives
/// `{ mark: 'line' }`, and a new layer is `{ mark: 'line' }` too. Hand-written specs of scripts can be the same.
/// A view in a layer, a concat, a facet or a repeat fails alike, unless the parent has an encoding that the
/// layers inherit. The empty encoding is added only to the spec that is compiled, every place that compiles
/// Vega-Lite calls this, so the authored spec in the script keeps its keys.
///
/// Returns the spec itself when no view lacks an encoding.
export function withViewEncodings<T>(spec: T): T {
    if (!isObject(spec)) return spec;
    let out: Record<string, unknown> | null = null;
    const set = (key: string, value: unknown) => {
        out ??= { ...spec };
        out[key] = value;
    };
    if ('mark' in spec && !isObject(spec.encoding)) set('encoding', {});
    for (const key of VIEW_LIST_KEYS) {
        const views = spec[key];
        if (!Array.isArray(views)) continue;
        const next = views.map(withViewEncodings);
        if (next.some((view, i) => view !== views[i])) set(key, next);
    }
    // The view of a facet or a repeat
    if (isObject(spec.spec)) {
        const view = withViewEncodings(spec.spec);
        if (view !== spec.spec) set('spec', view);
    }
    return (out ?? spec) as T;
}

/// The thickest bar in pixels, the rest of its band is air
const MAX_BAR_SIZE = 24;
/// The channels of positions whose scales the look of a view reads
const POSITION_CHANNELS = ['x', 'y'] as const;
/// The channels whose legends are a row of keys above the plot
const LEGEND_CHANNELS = ['color', 'fill', 'stroke'] as const;
/// The width of a column of the legend row, a key and a label of at most `LEGEND_LABEL_LIMIT`
const LEGEND_COLUMN_WIDTH = 120;
const LEGEND_LABEL_LIMIT = 96;
/// The part of the width of a chart that the legend row leaves to the y axis, the row starts at the plot
const LEGEND_AXIS_ALLOWANCE = 60;
/// The columns of the legend row: as many as fit the width of the container of the view, the width of a chart image
/// without one. Not the width of the plot: autosize fits the plot to the legend, a legend that took its columns from
/// the plot would get a second row after the fit and stick out above the chart.
const LEGEND_COLUMNS = `max(1, floor(((containerSize()[0] || ${CHART_IMAGE_WIDTH}) - ${LEGEND_AXIS_ALLOWANCE}) / ${LEGEND_COLUMN_WIDTH}))`;

/// The channels whose scales map values to colors
const COLOR_CHANNELS = ['color', 'fill', 'stroke'] as const;
/// The named ranges of the config, one per job of a color scale
const COLOR_JOB_RANGES = new Set(['category', 'ordinal', 'ramp', 'heatmap', 'diverging']);
/// The diverging schemes of Vega, a spec that names one shows the sides of a midpoint
const DIVERGING_SCHEMES = new Set([
    'blueorange', 'brownbluegreen', 'purplegreen', 'pinkyellowgreen', 'purpleorange', 'redblue', 'redgrey', 'redyellowblue',
    'redyellowgreen', 'spectral',
]);

/// The name of the scheme of a scale, a string or the name of a scheme object
function schemeName(scheme: unknown): string | null {
    if (typeof scheme === 'string') return scheme;
    return isObject(scheme) && typeof scheme.name === 'string' ? scheme.name : null;
}

/// Does a color scale set colors of its own: a scheme or a range that is no named range of the config?
function hasOwnColors(scale: Record<string, unknown>): boolean {
    return scale.scheme != null || (scale.range != null && !(typeof scale.range === 'string' && COLOR_JOB_RANGES.has(scale.range)));
}

/// The job of a color channel with a field: series, ordered steps, an amount or the sides of a midpoint, a midpoint is
/// a `domainMid` or a diverging scheme
function colorJob(def: Record<string, unknown>, scale: Record<string, unknown>): 'category' | 'ordinal' | 'ramp' | 'diverging' {
    if (def.type === 'nominal') return 'category';
    if (def.type === 'ordinal') return 'ordinal';
    return scale.domainMid != null || DIVERGING_SCHEMES.has(schemeName(scale.scheme) ?? '') ? 'diverging' : 'ramp';
}

/// The schemes that a job of a color scale may name
function schemesOf(job: 'category' | 'ordinal' | 'ramp' | 'diverging'): readonly string[] {
    return job === 'category' ? [] : job === 'diverging' ? CHART_SCHEMES.diverging : CHART_SCHEMES.sequential;
}

/// The color channel of a field with the colors of the job of its color: series take the categorical colors, ordered
/// categories steps of a sequential scheme, an amount a sequential scheme and the side of a midpoint a diverging one.
/// A scheme of `CHART_SCHEMES` for the job stays and reads its part for the color scheme of the surface.
/// Any other scheme or range of the spec goes for the default of the job, the rest of its scale stays. Returns the
/// channel itself when it has no field or sets no colors of its own.
function withColorJob(def: Record<string, unknown>, surface: string): Record<string, unknown> {
    if (typeof def.field !== 'string' || !isObject(def.scale)) return def;
    const scale = def.scale;
    const job = colorJob(def, scale);
    if (!hasOwnColors(scale) && !(job === 'diverging' && scale.range == null)) return def;
    const { scheme, range: _range, ...rest } = scale;
    const name = schemeName(scheme);
    if (job !== 'category' && name != null && scale.range == null && schemesOf(job).includes(name)) {
        return { ...def, scale: { ...rest, scheme: jobScheme(name, job, surface) } };
    }
    return { ...def, scale: job === 'category' ? rest : { ...rest, range: job } };
}

/// The roles that a spec names instead of a color, e.g. `"color": "muted"` for a reference line, and their colors
const COLOR_ROLES: Record<string, (colors: ChartColors) => string> = {
    accent: colors => colors.primary,
    muted: colors => colors.muted,
};

/// A color of a spec with a role resolved to its color, any other value as it is
function resolveRole(value: unknown, colors: ChartColors): unknown {
    return typeof value === 'string' && Object.hasOwn(COLOR_ROLES, value) ? COLOR_ROLES[value](colors) : value;
}

/// A mark with the roles of its colors resolved
function withMarkRoles(mark: unknown, colors: ChartColors): unknown {
    if (!isObject(mark)) return mark;
    let out: Record<string, unknown> | null = null;
    for (const key of COLOR_CHANNELS) {
        const value = resolveRole(mark[key], colors);
        if (value !== mark[key]) (out ??= { ...mark })[key] = value;
    }
    return out ?? mark;
}

/// A color channel with the roles of its values resolved, in its conditions too
function withChannelRoles(def: Record<string, unknown>, colors: ChartColors): Record<string, unknown> {
    let out: Record<string, unknown> | null = null;
    const value = resolveRole(def.value, colors);
    if (value !== def.value) (out ??= { ...def }).value = value;
    const resolveBranch = (branch: unknown): unknown => {
        if (!isObject(branch)) return branch;
        const next = resolveRole(branch.value, colors);
        return next === branch.value ? branch : { ...branch, value: next };
    };
    const condition = def.condition;
    if (Array.isArray(condition)) {
        const next = condition.map(resolveBranch);
        if (next.some((branch, i) => branch !== condition[i])) (out ??= { ...def }).condition = next;
    } else {
        const next = resolveBranch(condition);
        if (next !== condition) (out ??= { ...def }).condition = next;
    }
    return out ?? def;
}

/// The axis of a channel without its own labels: an axis that the spec doesn't format, leave out or label itself
function unformattedAxis(def: Record<string, unknown>): Record<string, unknown> | null {
    if (def.format != null || def.formatType != null || def.axis === null) return null;
    const axis = isObject(def.axis) ? def.axis : {};
    if (axis.format != null || axis.formatType != null || axis.labelExpr != null) return null;
    return axis;
}

/// Is the type of a channel discrete, a band of a bar?
function isBandChannel(channel: unknown): boolean {
    return isObject(channel) && (channel.type === 'nominal' || channel.type === 'ordinal') && channel.bin == null;
}

/// The look of a view that reads its scales, see `withChartLook`
function withViewLook(view: Record<string, unknown>, colors: ChartColors): Record<string, unknown> {
    // A color of the mark that names a role
    const markWithRoles = withMarkRoles(view.mark, colors);
    if (!isObject(view.encoding)) return markWithRoles === view.mark ? view : { ...view, mark: markWithRoles };
    let encoding = view.encoding;
    let mark = markWithRoles;
    const type = markType(mark);
    const setChannel = (channel: string, value: Record<string, unknown>) => {
        encoding = { ...encoding, [channel]: value };
    };

    // The labels of a quantitative or a time axis in one style, unless the spec formats them
    for (const channel of POSITION_CHANNELS) {
        const def = encoding[channel];
        if (!isObject(def) || def.bin != null) continue;
        const axis = unformattedAxis(def);
        if (axis == null) continue;
        if (def.type === 'quantitative' && def.stack !== 'normalize') {
            setChannel(channel, { ...def, axis: { ...axis, labelExpr: `${CHART_AXIS_FORMAT}(datum.value, domain('${channel}'))` } });
        } else if (def.type === 'temporal' && def.timeUnit == null) {
            const utc = isObject(def.scale) && def.scale.type === 'utc';
            setChannel(channel, { ...def, axis: { ...axis, labelExpr: `${CHART_TIME_FORMAT}(datum.value, domain('${channel}'), ${utc})` } });
        }
    }

    // The colors of a color scale by the job of its field, whatever scheme the spec names, and the roles that the
    // values of the channel name
    for (const channel of COLOR_CHANNELS) {
        const def = encoding[channel];
        if (!isObject(def)) continue;
        const next = withChannelRoles(withColorJob(def, colors.surface), colors);
        if (next !== def) setChannel(channel, next);
    }

    // The legend of the series is a row of keys above the plot, as many columns as fit the width, without the title
    // that repeats the name of the field. A legend of numbers keeps its place and its title.
    for (const channel of LEGEND_CHANNELS) {
        const def = encoding[channel];
        if (!isObject(def) || typeof def.field !== 'string' || (def.type !== 'nominal' && def.type !== 'ordinal')) continue;
        if (def.legend === null || (isObject(def.legend) && def.legend.orient != null)) continue;
        const legend = isObject(def.legend) ? def.legend : {};
        setChannel(channel, {
            ...def,
            legend: {
                orient: 'top',
                direction: 'horizontal',
                columns: { expr: LEGEND_COLUMNS },
                labelLimit: LEGEND_LABEL_LIMIT,
                ...('title' in legend ? {} : { title: null }),
                ...legend,
            },
        });
    }

    // A bar at most `MAX_BAR_SIZE` thick, centered in its band. Grouped bars and bars of a size of their own keep theirs.
    if (type === 'bar' && encoding.size == null && encoding.xOffset == null && encoding.yOffset == null) {
        const markDef = isObject(mark) ? mark : { type };
        for (const [channel, size] of [['x', 'width'], ['y', 'height']] as const) {
            if (!isBandChannel(encoding[channel]) || markDef[size] != null || markDef.size != null) continue;
            mark = { ...markDef, [size]: { expr: `min(bandwidth('${channel}'), ${MAX_BAR_SIZE})` } };
            break;
        }
    }

    // The keys of the legend of an area are opaque, its fill is a wash
    const color = encoding.color;
    if (type === 'area' && isObject(color) && typeof color.field === 'string' && color.legend !== null) {
        const legend = isObject(color.legend) ? color.legend : {};
        const legendEncoding = isObject(legend.encoding) ? legend.encoding : {};
        const symbols = isObject(legendEncoding.symbols) ? legendEncoding.symbols : {};
        if (symbols.fillOpacity == null) {
            setChannel('color', { ...color, legend: { ...legend, encoding: { ...legendEncoding, symbols: { ...symbols, fillOpacity: { value: 1 } } } } });
        }
    }
    return encoding === view.encoding && mark === view.mark ? view : { ...view, mark, encoding };
}

/// Give a chart the parts of its look that read its scales or its size: the labels of a quantitative axis in one style,
/// compact when its domain reaches ten thousand, the labels of a time axis in one format by the span of its domain (the
/// functions find the scale by the name of its channel), bars at most 24px thick in their band, the legend of the
/// series as a row above the plot with as many columns as fit its width, the legend of an area with opaque keys. A color
/// scale takes the colors of the job of its field (`withColorJob`), a color that names a role (`accent`, `muted`) its
/// color of the theme.
///
/// Only a single view or a layer of views with shared scales, the scales of other specs have other names. The script
/// and the chart builder keep the authored spec, every place that renders a chart calls this.
///
/// Returns the spec itself when nothing changes.
export function withChartLook<T>(spec: T, colors: ChartColors = LIGHT_CHART_COLORS): T {
    if (!isObject(spec) || spec.resolve != null) return spec;
    if ('mark' in spec) return withViewLook(spec, colors) as T;
    if (!Array.isArray(spec.layer)) return spec;
    const layers = spec.layer as unknown[];
    if (!layers.every(layer => isObject(layer) && 'mark' in layer)) return spec;
    const next = layers.map(layer => withViewLook(layer as Record<string, unknown>, colors));
    return next.some((layer, i) => layer !== layers[i]) ? { ...spec, layer: next } as T : spec;
}

/// The name of the param of the crosshair, with a suffix if the spec has a param of that name
const CROSSHAIR_PARAM = '__dashql_crosshair';
/// The most series that the readout of a crosshair lists
export const CROSSHAIR_MAX_SERIES = 12;
/// The channels of a view that gets a crosshair, any other channel draws something the readout can't list
const CROSSHAIR_CHANNELS = new Set(['x', 'y', 'color', 'tooltip']);

/// The field of a channel that a crosshair can read: a field without an aggregate, a bin or a time unit
function plainField(channel: unknown, types: readonly string[]): string | null {
    if (!isObject(channel) || typeof channel.field !== 'string' || !types.includes(channel.type as string)) return null;
    if (channel.aggregate != null || channel.bin != null || channel.timeUnit != null) return null;
    return channel.field;
}

/// A value of a column as a field name of Vega-Lite, which reads dots and brackets as nested fields
function escapeField(name: string): string {
    return name.replace(/[.[\]\\]/g, '\\$&');
}

/// Give a line or an area over a temporal or quantitative x a crosshair: a rule at the x nearest to the pointer and one
/// tooltip that lists every series at that x.
///
/// The view becomes the first layer of the spec with its mark, encoding and selections, the rule the second. The rule
/// pivots the rows to one row per x with a column per series, the series are the values of the color field in the
/// rows. The data, the transforms and the other params of the spec stay on top, so they hold for both layers, the
/// cross filter of the app among them. Only the charts of the app get a crosshair, never the script or chart images.
///
/// Returns the spec itself for any other spec: composed views, other marks, aggregated, binned or time unit fields,
/// more channels than x, y and color, or more than `CROSSHAIR_MAX_SERIES` series.
export function withCrosshair<T>(spec: T, rows: readonly Record<string, unknown>[]): T {
    if (!isObject(spec) || !isObject(spec.encoding)) return spec;
    const mark = markType(spec.mark);
    if (mark !== 'line' && mark !== 'area') return spec;
    const encoding = spec.encoding;
    if (Object.keys(encoding).some(channel => !CROSSHAIR_CHANNELS.has(channel))) return spec;
    const x = plainField(encoding.x, ['temporal', 'quantitative']);
    const y = plainField(encoding.y, ['quantitative']);
    if (x == null || y == null || !isObject(encoding.x)) return spec;
    // A color without a field is one series
    const color = isObject(encoding.color) && 'field' in encoding.color ? plainField(encoding.color, ['nominal', 'ordinal']) : null;
    if (isObject(encoding.color) && 'field' in encoding.color && color == null) return spec;

    // The readout names x and a single series like their axes
    const readX = { field: x, type: encoding.x.type, ...(encoding.x.title != null ? { title: encoding.x.title } : {}) };
    let readout: Record<string, unknown>[];
    let transform: Record<string, unknown>[] = [];
    if (color == null) {
        const title = isObject(encoding.y) ? encoding.y.title : null;
        readout = [readX, { field: y, type: 'quantitative', ...(title != null ? { title } : {}) }];
    } else {
        // The pivot names its columns after the values of the color field
        const series = new Set<string>();
        for (const row of rows) {
            series.add(String(row[color]));
            if (series.size > CROSSHAIR_MAX_SERIES) return spec;
        }
        transform = [{ pivot: color, value: y, groupby: [x] }];
        readout = [readX, ...[...series].map(name => ({ field: escapeField(name), type: 'quantitative', title: name }))];
    }

    const params = Array.isArray(spec.params) ? spec.params as unknown[] : [];
    const names = new Set(params.map(param => isObject(param) ? param.name : null));
    let name = CROSSHAIR_PARAM;
    for (let suffix = 2; names.has(name); ++suffix) name = `${CROSSHAIR_PARAM}_${suffix}`;
    // The selections belong to the view, the variables stay on top
    const selections = params.filter(param => isObject(param) && param.select != null);
    const variables = params.filter(param => !(isObject(param) && param.select != null));

    const { mark: _mark, encoding: _encoding, params: _params, ...top } = spec;
    const view: Record<string, unknown> = { mark: spec.mark, encoding };
    if (selections.length > 0) view.params = selections;
    const rule = {
        transform,
        mark: { type: 'rule', strokeWidth: 1 },
        encoding: {
            x: encoding.x,
            opacity: { condition: { param: name, empty: false, value: 1 }, value: 0 },
            tooltip: readout,
        },
        params: [{ name, select: { type: 'point', fields: [x], nearest: true, on: 'pointermove', clear: 'pointerout' } }],
    };
    return { ...top, ...(variables.length > 0 ? { params: variables } : {}), layer: [view, rule] } as T;
}

/// The keys of a spec that set the size of a chart, DashQL fits every chart to its card
const SIZE_KEYS = ['width', 'height', 'autosize', 'padding'];

/// The fields that the encodings of a spec read and the fields that its transforms make, in all of its views
function collectFields(spec: unknown, read: Set<string>, made: Set<string>): void {
    if (Array.isArray(spec)) {
        for (const item of spec) collectFields(item, read, made);
        return;
    }
    if (!isObject(spec)) return;
    if (Array.isArray(spec.transform)) {
        for (const transform of spec.transform) {
            if (!isObject(transform)) continue;
            // `as` names the outputs of calculate, bin, timeUnit, fold, window, joinaggregate, aggregate, ...
            const outputs = [transform.as, ...(['aggregate', 'window', 'joinaggregate'] as const).flatMap(key =>
                Array.isArray(transform[key]) ? (transform[key] as unknown[]).map(op => isObject(op) ? op.as : null) : [])];
            for (const output of outputs.flat()) if (typeof output === 'string') made.add(output);
        }
    }
    if (isObject(spec.encoding)) {
        for (const channel of Object.values(spec.encoding)) {
            for (const definition of Array.isArray(channel) ? channel : [channel]) {
                if (!isObject(definition)) continue;
                if (typeof definition.field === 'string') read.add(definition.field);
                // The conditions of a channel read fields too
                const condition = definition.condition;
                for (const branch of Array.isArray(condition) ? condition : [condition]) {
                    if (isObject(branch) && typeof branch.field === 'string') read.add(branch.field);
                }
            }
        }
    }
    for (const key of [...VIEW_LIST_KEYS, 'spec']) collectFields(spec[key], read, made);
}

/// What a scale of colors that a spec picks is told: the jobs of colors that the theme colors
const COLOR_SCALE_HINT = 'DashQL colors a scale by the job of its field: a nominal field tells series apart with the colors '
    + 'of the theme, an ordinal one takes ordered steps and a quantitative one shows an amount, both in '
    + `${CHART_SCHEMES.sequential.join(', ')}; with scale.domainMid it shows the sides of a midpoint in `
    + `${CHART_SCHEMES.diverging.join(', ')}; the first scheme is the default`;
/// What a fixed color that a spec picks is told: the roles of colors and the emphasis
const COLOR_VALUE_HINT = 'name a role instead, "accent" or "muted", or emphasize series with the highlight= arg of the tag';

/// The colors that the views of a spec pick themselves: the schemes and ranges of color scales and the fixed colors of
/// marks and channels that name no role
function collectColorPicks(spec: unknown, picks: string[]): void {
    if (!isObject(spec)) return;
    const fixed = (where: string, value: unknown) => {
        if (typeof value === 'string' && !Object.hasOwn(COLOR_ROLES, value)) picks.push(`${where} ${JSON.stringify(value)}, ${COLOR_VALUE_HINT}`);
    };
    if (isObject(spec.mark)) for (const key of COLOR_CHANNELS) fixed(`mark.${key} is`, spec.mark[key]);
    if (isObject(spec.encoding)) {
        for (const channel of COLOR_CHANNELS) {
            const def = spec.encoding[channel];
            if (!isObject(def)) continue;
            if (isObject(def.scale) && hasOwnColors(def.scale)) {
                const name = schemeName(def.scale.scheme);
                const allowed = typeof def.field === 'string' && name != null && def.scale.range == null
                    && schemesOf(colorJob(def, def.scale)).includes(name);
                if (!allowed) {
                    const own = def.scale.scheme != null ? `scale.scheme ${JSON.stringify(def.scale.scheme)}` : `scale.range ${JSON.stringify(def.scale.range)}`;
                    picks.push(`${channel} sets ${own}, ${COLOR_SCALE_HINT}`);
                }
            }
            fixed(`${channel}.value is`, def.value);
            for (const branch of Array.isArray(def.condition) ? def.condition : [def.condition]) {
                if (isObject(branch)) fixed(`${channel}.condition.value is`, branch.value);
            }
        }
    }
    for (const key of VIEW_LIST_KEYS) {
        const views = spec[key];
        if (Array.isArray(views)) for (const view of views) collectColorPicks(view, picks);
    }
    collectColorPicks(spec.spec, picks);
}

/// The problems of a chart that compiles: fields that the result doesn't have, sizes and colors that DashQL decides. The
/// columns are the columns of the result of its query, null without a result.
export function chartSpecProblems(spec: Record<string, unknown>, columns: readonly string[] | null): string[] {
    const problems: string[] = [];
    const sizes = SIZE_KEYS.filter(key => key in spec);
    if (sizes.length > 0) problems.push(`leave the size to DashQL, it fits every chart to its card: remove ${sizes.join(', ')}`);
    const picks: string[] = [];
    collectColorPicks(spec, picks);
    for (const pick of picks) problems.push(`leave the colors to DashQL: ${pick}`);
    if (columns != null) {
        const read = new Set<string>();
        const made = new Set<string>();
        collectFields(spec, read, made);
        const known = new Set(columns);
        // A field of a nested value or with escapes starts with the name of its column
        const missing = [...read].filter(field => !made.has(field) && !known.has(field) && !known.has(field.split(/(?<!\\)[.[]/)[0].replace(/\\(.)/g, '$1')));
        for (const field of missing) problems.push(`the field ${JSON.stringify(field)} is no column of the result, its columns are ${columns.join(', ') || 'none'}`);
    }
    return problems;
}

/// The logger that Vega-Lite reports problems to
interface VegaLiteLogger {
    level(): VegaLiteLogger;
    error(...message: unknown[]): VegaLiteLogger;
    warn(...message: unknown[]): VegaLiteLogger;
    info(...message: unknown[]): VegaLiteLogger;
    debug(...message: unknown[]): VegaLiteLogger;
}

/// The compiler of Vega-Lite, the callers load it
export type VegaLiteCompile = (spec: TopLevelSpec, options: { logger: VegaLiteLogger }) => unknown;

/// The problems of a Vega-Lite spec: the errors and warnings of compiling it without data
export function compileProblems(compile: VegaLiteCompile, spec: Record<string, unknown>): string[] {
    const problems: string[] = [];
    const text = (message: unknown) => typeof message === 'string' ? message : stringifyError(message);
    const collect = (...message: unknown[]) => {
        problems.push(message.map(text).join(' '));
        return logger;
    };
    const logger: VegaLiteLogger = { level: () => logger, error: collect, warn: collect, info: () => logger, debug: () => logger };
    try {
        compile({ ...withViewEncodings(spec), data: { values: [] } } as TopLevelSpec, { logger });
    } catch (e: unknown) {
        problems.push(text(e));
    }
    return problems;
}
