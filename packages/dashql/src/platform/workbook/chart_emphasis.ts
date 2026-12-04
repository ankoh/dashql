// The emphasis of a chart: the series or the bars that a boolean column of the result marks keep their colors, the
// others turn gray. The `highlight` arg of a `@vis vegalite` tag names the column, the core checks that it is an output
// column of the query (`analyzer/vis_tags.rs`). The pass reads the values of the rows, so it is TypeScript, like the
// crosshair of `chart_config.ts`, and it runs when a chart is rendered: the script keeps its spec.
import type { ChartColors } from './chart_config.js';

/// The label of the gray series in the legend
export const EMPHASIS_OTHER = 'Other';

/// The colors of the emphasis: the categorical colors of the highlighted series in order, the color of a highlighted
/// bar and the gray of the rest
export type EmphasisColors = Pick<ChartColors, 'categorical' | 'primary' | 'muted'>;

/// The marks that draw a series as one shape and stack nothing by default, the highlighted series get a layer above the
/// gray ones
const LAYERED_MARKS = new Set(['line', 'trail']);
/// The marks that draw a shape per row and that a category on a position channel can emphasize without a color field
const ROW_MARKS = new Set(['bar', 'point', 'circle', 'square', 'tick', 'rect']);
/// The channels of facets, a view with them can't be a layer
const FACET_CHANNELS = ['row', 'column', 'facet'];
/// The channels that would paint over the color channel
const PAINT_CHANNELS = ['fill', 'stroke'];

type Row = Readonly<Record<string, unknown>>;
type Value = string | number | boolean;

function isObject(value: unknown): value is Record<string, unknown> {
    return value != null && typeof value === 'object' && !Array.isArray(value);
}

/// The type of the mark of a view, null without one
function markType(view: Record<string, unknown>): unknown {
    return isObject(view.mark) ? view.mark.type : view.mark;
}

/// The field of a channel that names a column of the rows as it is: nominal or ordinal, without an aggregate, a bin, a
/// time unit or a condition, and no nested field, which Vega-Lite reads from dots and brackets
function columnField(channel: unknown): string | null {
    if (!isObject(channel) || typeof channel.field !== 'string') return null;
    if (channel.type !== 'nominal' && channel.type !== 'ordinal') return null;
    if (channel.aggregate != null || channel.bin != null || channel.timeUnit != null || channel.condition != null) return null;
    return /[.[\]\\]/.test(channel.field) ? null : channel.field;
}

/// Does a view have selections? A view with selections stays one layer, two layers would declare them twice.
function hasSelections(params: unknown): boolean {
    return Array.isArray(params) && params.some(param => isObject(param) && param.select != null);
}

/// Numbers in their order, other values in the order of their texts
function compareValues(left: Value, right: Value): number {
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    const [l, r] = [String(left), String(right)];
    return l < r ? -1 : l > r ? 1 : 0;
}

/// The values of a field in the rows where the column is true, in ascending order like the domains of Vega-Lite, and
/// the values of the other rows in the order of the rows. Null if there is nothing to emphasize: no highlighted row,
/// only highlighted rows, more highlighted values than colors or a highlighted value that is no string, number or
/// boolean.
function splitValues(rows: readonly Row[], column: string, field: string, colors: number): { highlighted: Value[]; others: unknown[] } | null {
    const highlighted = new Set<unknown>();
    const values = new Set<unknown>();
    for (const row of rows) {
        values.add(row[field]);
        if (row[column] === true) highlighted.add(row[field]);
    }
    const others = [...values].filter(value => !highlighted.has(value));
    if (highlighted.size === 0 || others.length === 0 || highlighted.size > colors) return null;
    const scalars = [...highlighted].filter((value): value is Value => ['string', 'number', 'boolean'].includes(typeof value));
    if (scalars.length !== highlighted.size) return null;
    return { highlighted: scalars.sort(compareValues), others };
}

/// A Vega expression that tests whether the value of a field is one of the highlighted values
function memberTest(field: string, highlighted: readonly Value[]): string {
    return `indexof(${JSON.stringify(highlighted)}, datum[${JSON.stringify(field)}]) >= 0`;
}

/// The emphasis of a view: its new encoding, and the test of the highlighted rows if the view is drawn as two layers,
/// the gray series below the highlighted ones
interface ViewEmphasis {
    encoding: Record<string, unknown>;
    layers: string | null;
}

/// The emphasis of a view with a mark and an encoding, null if the view stays as it is
function emphasizeView(view: Record<string, unknown>, selections: unknown, rows: readonly Row[], column: string, colors: EmphasisColors): ViewEmphasis | null {
    const encoding = view.encoding;
    if (!isObject(encoding) || FACET_CHANNELS.some(channel => channel in encoding) || PAINT_CHANNELS.some(channel => channel in encoding)) return null;
    const mark = markType(view);
    const color = encoding.color;
    if (isObject(color) && color.condition != null) return null;

    // Series: the color scale maps the highlighted series to the categorical colors and the others to gray. The series
    // keep their names, in the tooltips and in the crosshair; the legend lists the highlighted ones and `Other`.
    if (isObject(color) && 'field' in color) {
        const field = columnField(color);
        if (field == null) return null;
        const values = splitValues(rows, column, field, colors.categorical.length);
        if (values == null) return null;
        const { highlighted, others } = values;
        const domain = [...new Set([...highlighted, ...others, EMPHASIS_OTHER])];
        const range = domain.map((_, i) => i < highlighted.length ? colors.categorical[i] : colors.muted);
        const legendValues = [...new Set<unknown>([...highlighted, EMPHASIS_OTHER])];
        const { sort: _sort, ...rest } = color;
        const legend = color.legend === null ? null : { ...(isObject(color.legend) ? color.legend : {}), values: legendValues };
        const layered = LAYERED_MARKS.has(mark as string) && !hasSelections(selections);
        return {
            encoding: { ...encoding, color: { ...rest, scale: { domain, range }, legend } },
            layers: layered ? memberTest(field, highlighted) : null,
        };
    }

    // Bars or points over a category: the highlighted ones get the color of a single series, the others gray
    if (!ROW_MARKS.has(mark as string)) return null;
    const field = columnField(encoding.x) ?? columnField(encoding.y);
    if (field == null) return null;
    const values = splitValues(rows, column, field, colors.categorical.length);
    if (values == null) return null;
    const test = memberTest(field, values.highlighted);
    return { encoding: { ...encoding, color: { condition: { test, value: colors.primary }, value: colors.muted } }, layers: null };
}

/// The two layers of an emphasized view: the gray series, then the highlighted ones above them
function layersOf(view: Record<string, unknown>, test: string): Record<string, unknown>[] {
    const transform = Array.isArray(view.transform) ? view.transform as unknown[] : [];
    return [`!(${test})`, test].map(filter => ({ ...view, transform: [...transform, { filter }] }));
}

/// Emphasize the series or the bars of a chart whose rows have `true` in a boolean column, the `highlight` arg of the
/// `@vis vegalite` tag. The emphasis acts on the spec that is rendered, after the look and the crosshair of
/// `chart_config.ts`, the script keeps its spec.
///
/// - A view with a nominal or ordinal color field: the series of the highlighted rows keep their names and get the
///   categorical colors in order, every other series turns gray. The color scale gets an explicit domain and range, the
///   legend lists the highlighted series and `Other` in gray. A line or a trail is drawn as two layers, the gray series
///   below the highlighted ones; other marks keep their stacks and their order.
/// - A view of bars or points over a nominal or ordinal x or y without a color field: the highlighted categories get the
///   color of a single series, the others gray, without a legend.
/// - A layer, e.g. the view and the rule of the crosshair: each view of it, the rule stays as it is, so the readout of
///   the crosshair still lists every series.
///
/// Returns the spec itself without a column, without a row where the column is true, when every row is highlighted,
/// and for any other spec: composed views, facets, a layer with an encoding of its own, a color with a condition or
/// an aggregate, fields of nested values, more highlighted series than categorical colors.
export function withEmphasis<T>(spec: T, rows: readonly Row[], column: string | null | undefined, colors: EmphasisColors): T {
    if (column == null || !isObject(spec) || !rows.some(row => row[column] === true)) return spec;
    // A single view: its selections and the other params are on top
    if ('mark' in spec) {
        const emphasis = emphasizeView(spec, spec.params, rows, column, colors);
        if (emphasis == null) return spec;
        if (emphasis.layers == null) return { ...spec, encoding: emphasis.encoding } as T;
        const { mark, encoding: _encoding, ...top } = spec;
        return { ...top, layer: layersOf({ mark, encoding: emphasis.encoding }, emphasis.layers) } as T;
    }
    if (!Array.isArray(spec.layer) || spec.encoding != null) return spec;
    const layers = spec.layer as unknown[];
    let changed = false;
    const next = layers.flatMap(layer => {
        if (!isObject(layer) || !('mark' in layer)) return [layer];
        const emphasis = emphasizeView(layer, layer.params, rows, column, colors);
        if (emphasis == null) return [layer];
        changed = true;
        const view = { ...layer, encoding: emphasis.encoding };
        return emphasis.layers == null ? [view] : layersOf(view, emphasis.layers);
    });
    return changed ? { ...spec, layer: next } as T : spec;
}
