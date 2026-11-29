import type * as core from '@akohn/dashql';

import { type DataflowEdge, DataflowEdgeKind, type DataflowGraph, type DataflowInput, type DataflowPort, type DataflowScript, type DataflowStatement } from './dataflow_graph.js';

/// The space between an edge inside a box and the left border of the box, per statement that it spans
const INTERNAL_EDGE_GUTTER = 3;
const INTERNAL_EDGE_GUTTER_STEP = 2;
/// The least horizontal distance between the ports of an edge to a target on the right
const EDGE_STUB = 12;
/// The least reach of the control points of a curve between rows at different heights
const EDGE_CURVE = 40;
/// The reach of the control points of the bends of an edge back to a target on the left
const EDGE_LOOP = 48;
/// The space around the badge on the straight trunk of a bus
const EDGE_TRUNK_MARGIN = 8;
export const EDGE_BADGE_HEIGHT = 15;
const EDGE_BADGE_MIN_WIDTH = 25;

export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/// A statement row of a box
export interface DataflowSceneRow {
    statement: DataflowStatement;
    /// The top of the row on the canvas
    y: number;
    /// Do edges end or start at the row?
    input: boolean;
    output: boolean;
}

/// A script box
export interface DataflowSceneBox extends Rect {
    script: DataflowScript;
    rows: DataflowSceneRow[];
    /// The chart below the visualized statement
    chart: Rect | null;
    /// Does an edge end or start at a statement of the box that has no row?
    input: boolean;
    output: boolean;
}

/// The box of an input: a header with the name and one row with the value
export interface DataflowSceneInput extends Rect {
    input: DataflowInput;
    /// The top of the row of the value on the canvas
    rowY: number;
    /// Does an edge start at the input?
    output: boolean;
}

/// An edge
export interface DataflowSceneEdge {
    key: string;
    kind: DataflowEdgeKind;
    from: DataflowPort;
    to: DataflowPort;
    /// The input that an input edge starts at
    input: string | null;
    /// Do both ends lie in one box?
    internal: boolean;
    path: string;
    /// The name of the relation of a table edge, at the middle of the edge
    badge: { x: number; y: number; width: number; text: string } | null;
}

export interface DataflowScene {
    boxes: DataflowSceneBox[];
    inputs: DataflowSceneInput[];
    edges: DataflowSceneEdge[];
    /// The bounds of the boxes
    bounds: Rect;
}

/// The position and size of a box, from the layout
export interface DataflowBoxPosition {
    x: number;
    y: number;
    width: number;
    height: number;
    rows: number[];
}

/// The size of a resized box, null for the defaults of the layout
export interface DataflowBoxSize {
    width: number | null;
    chartHeight: number | null;
}

/// Where a box was, for the layout: saved in its `@flow` tag, or where the last layout or a drop put it
export interface DataflowHint {
    x: number;
    y: number;
    /// Was the box just dropped here by the user?
    dropped?: boolean;
}

/// The inputs of the layout of a graph: a box per script, then a box of one row per input, and the edges between
/// statements of different boxes. Boxes with hints keep their columns, their order in a column and their y.
export function dataflowLayoutInput(
    graph: DataflowGraph,
    hint: (script: DataflowScript) => DataflowHint | null,
    chartStatement: (script: DataflowScript) => number | null,
    hintInput: (input: DataflowInput) => DataflowHint | null = () => null,
    size: (script: DataflowScript) => DataflowBoxSize | null = () => null,
): { boxes: core.DataflowLayoutBox[]; edges: core.DataflowLayoutEdge[] } {
    const hintOf = (h: DataflowHint | null) => (h == null ? {} : { hint: { x: h.x, y: h.y }, ...(h.dropped ? { dropped: true } : {}) });
    const index = new Map(graph.scripts.map((s, i) => [s.scriptKey, i]));
    const inputIndex = new Map(graph.inputs.map((input, i) => [input.name, graph.scripts.length + i]));
    const boxes: core.DataflowLayoutBox[] = graph.scripts.map(script => {
        const sized = size(script);
        return {
            statements: script.statements.length,
            chartStatement: chartStatement(script),
            ...hintOf(hint(script)),
            ...(sized?.width != null ? { width: sized.width } : {}),
            ...(sized?.chartHeight != null ? { chartHeight: sized.chartHeight } : {}),
        };
    });
    for (const input of graph.inputs) {
        boxes.push({ statements: 1, input: true, ...hintOf(hintInput(input)) });
    }
    const edges = graph.edges.flatMap(edge => {
        const fromBox = edge.input != null ? inputIndex.get(edge.input) : index.get(edge.from.scriptKey);
        const toBox = index.get(edge.to.scriptKey);
        if (fromBox == null || toBox == null || fromBox === toBox) return [];
        return [{ fromBox, fromStatement: edge.from.statementId, toBox, toStatement: edge.to.statementId }];
    });
    return { boxes, edges };
}

/// The height of the chart of a laid out box: the space between the row of the chart and the next row, or the bottom
export function dataflowChartHeight(p: DataflowBoxPosition, chartAt: number, config: core.DataflowLayoutConfig): number {
    const top = (p.rows[chartAt] ?? 0) + config.rowHeight + config.rowPadding;
    const bottom = p.rows[chartAt + 1] ?? p.height - config.rowPadding;
    return Math.max(0, bottom - top);
}

/// A laid out box with another width and chart height, the rows below the chart move with its bottom
export function resizeDataflowBox(
    p: DataflowBoxPosition,
    chartAt: number | null,
    width: number,
    chartHeight: number | null,
    config: core.DataflowLayoutConfig,
): DataflowBoxPosition {
    if (chartAt == null || chartHeight == null) return { ...p, width };
    const delta = chartHeight - dataflowChartHeight(p, chartAt, config);
    return { ...p, width, height: p.height + delta, rows: p.rows.map((y, i) => (i > chartAt ? y + delta : y)) };
}

/// The vertical center of the port of a statement on the canvas
function portY(box: DataflowSceneBox, statementId: number, config: core.DataflowLayoutConfig): number {
    const row = box.rows[statementId];
    if (row == null) return box.y + config.headerHeight / 2;
    return row.y + config.rowHeight / 2;
}

/// The width of the frame that the ports of a box sit on: the statement rows
function portFrameWidth(box: Rect, config: core.DataflowLayoutConfig): number {
    return box.width - 2 * config.rowPadding;
}

/// An orthogonal path through points with rounded corners
function roundedPath(points: [number, number][], radius: number): string {
    const out = [`M ${points[0][0]} ${points[0][1]}`];
    for (let i = 1; i < points.length - 1; ++i) {
        const [px, py] = points[i - 1];
        const [x, y] = points[i];
        const [nx, ny] = points[i + 1];
        const r = Math.min(radius, Math.hypot(x - px, y - py) / 2, Math.hypot(nx - x, ny - y) / 2);
        const before = [x - Math.sign(x - px) * r, y - Math.sign(y - py) * r];
        const after = [x + Math.sign(nx - x) * r, y + Math.sign(ny - y) * r];
        out.push(`L ${before[0]} ${before[1]}`, `Q ${x} ${y}, ${after[0]} ${after[1]}`);
    }
    const [lx, ly] = points[points.length - 1];
    out.push(`L ${lx} ${ly}`);
    return out.join(' ');
}

/// The part of a box that edges are routed around
type EdgeEnd = Rect;

/// The x of the output port of a box
function outputX(from: EdgeEnd, config: core.DataflowLayoutConfig): number {
    return from.x + (from.width + portFrameWidth(from, config)) / 2;
}

/// The x of the input port of a box
function inputX(to: EdgeEnd, config: core.DataflowLayoutConfig): number {
    return to.x + (to.width - portFrameWidth(to, config)) / 2;
}

/// The route of an edge from the output port of a row to the input port of a row of another box. A target to the
/// right is reached with a cubic curve that leaves and enters its ports horizontally, after a straight trunk out of
/// the source when the edge is part of a bus. A target to the left is reached with a loop around the boxes: a bend
/// out of the source, a straight run back between the boxes or below both, and a bend into the target. Returns the
/// path and the middle of the route.
function routeEdge(
    from: EdgeEnd,
    fromY: number,
    to: EdgeEnd,
    toY: number,
    config: core.DataflowLayoutConfig,
    trunk: number | null = null,
): { path: string; middle: [number, number] } {
    const x1 = outputX(from, config);
    const x2 = inputX(to, config);
    if (x2 - x1 >= 2 * EDGE_STUB) {
        if (fromY === toY) return { path: `M ${x1} ${fromY} L ${x2} ${toY}`, middle: [(x1 + x2) / 2, fromY] };
        const xs = trunk != null && x2 - trunk >= 2 * EDGE_STUB ? trunk : x1;
        const d = Math.max((x2 - xs) / 2, Math.min(Math.abs(toY - fromY), EDGE_CURVE));
        const head = xs === x1 ? `M ${x1} ${fromY}` : `M ${x1} ${fromY} L ${xs} ${fromY}`;
        // A symmetric cubic passes through the middle of its ends
        return { path: `${head} C ${xs + d} ${fromY}, ${x2 - d} ${toY}, ${x2} ${toY}`, middle: [(xs + x2) / 2, (fromY + toY) / 2] };
    }
    // Back around the boxes: between them if there is space, below both otherwise
    const [fromBottom, toBottom] = [from.y + from.height, to.y + to.height];
    let cy: number;
    if (to.y - fromBottom >= 2 * EDGE_STUB) cy = (fromBottom + to.y) / 2;
    else if (from.y - toBottom >= 2 * EDGE_STUB) cy = (toBottom + from.y) / 2;
    else cy = Math.max(fromBottom, toBottom) + config.boxGap / 2;
    // The bends turn at the ports, or both at the middle when the target is slightly right of the source
    const [ox, ix] = x2 <= x1 ? [x1, x2] : [(x1 + x2) / 2, (x1 + x2) / 2];
    const path = [
        `M ${x1} ${fromY}`,
        `C ${x1 + EDGE_LOOP} ${fromY}, ${ox + EDGE_LOOP} ${cy}, ${ox} ${cy}`,
        `L ${ix} ${cy}`,
        `C ${ix - EDGE_LOOP} ${cy}, ${x2 - EDGE_LOOP} ${toY}, ${x2} ${toY}`,
    ].join(' ');
    return { path, middle: [(ox + ix) / 2, cy] };
}

/// The path of an edge between two rows of one box, along the left border of the rows inside the padding of the box
function internalEdgePath(box: DataflowSceneBox, fromY: number, toY: number, span: number, config: core.DataflowLayoutConfig): string {
    const x = box.x + config.rowPadding;
    const gutter = Math.min(config.rowPadding - 1, INTERNAL_EDGE_GUTTER + INTERNAL_EDGE_GUTTER_STEP * Math.min(Math.max(span - 1, 0), 2));
    return roundedPath([[x, fromY], [x - gutter, fromY], [x - gutter, toY], [x, toY]], 3);
}

/// The key of the box of a script on the canvas
export function nodeKeyOfScript(scriptKey: number): string {
    return `script:${scriptKey}`;
}

/// The key of the box of an input on the canvas
export function nodeKeyOfInput(name: string): string {
    return `input:${name}`;
}

/// The key of the route of an edge between the rows of two boxes
export function dataflowRouteKey(from: string, fromStatement: number, to: string, toStatement: number): string {
    return `${from}.${fromStatement}>${to}.${toStatement}`;
}

/// A route of the layout, with the boxes at its ends when it was laid out
export interface DataflowLaidOutRoute {
    from: Rect;
    to: Rect;
    points: core.DataflowPoint[];
}

/// How the edges between boxes are routed: along the routes of the layout while their boxes stay where the layout put
/// them and no other box is moved onto them, around the boxes by the router otherwise
export interface DataflowRouting {
    /// The routes of the last layout that arranged every box, by `dataflowRouteKey`
    laidOut: ReadonlyMap<string, DataflowLaidOutRoute>;
    /// Routes edges around boxes, null for an edge without a way around them
    route: (boxes: Rect[], edges: core.DataflowRouteEdge[]) => (core.DataflowPoint[] | null)[];
}

/// The radius of the rounded corners of a route
const ROUTE_CORNER_RADIUS = 8;
/// A route steps up or down this little, or less, with one smooth bend instead of two corners
const ROUTE_JOG = 24;

/// The path of a polyline of horizontal and vertical segments with rounded corners. A short vertical step between two
/// horizontal segments that run the same way is one smooth bend: two tight corners would read as a hop.
function orthogonalPath(input: core.DataflowPoint[], radius: number): string {
    // Without repeated points and without points in the middle of a straight run
    const points: core.DataflowPoint[] = [];
    for (const p of input) {
        const last = points[points.length - 1];
        if (last != null && last[0] === p[0] && last[1] === p[1]) continue;
        const before = points[points.length - 2];
        if (before != null && last != null && ((before[0] === last[0] && last[0] === p[0]) || (before[1] === last[1] && last[1] === p[1]))) points.pop();
        points.push(p);
    }
    const out = [`M ${points[0][0]} ${points[0][1]}`];
    let i = 1;
    while (i < points.length - 1) {
        const [px, py] = points[i - 1];
        const [x, y] = points[i];
        const [nx, ny] = points[i + 1];
        const next = points[i + 2];
        if (next != null && py === y && x === nx && ny === next[1] && Math.abs(ny - y) <= ROUTE_JOG) {
            const [into, out_] = [Math.sign(x - px), Math.sign(next[0] - nx)];
            if (into !== 0 && into === out_) {
                // The bend reaches out on both sides of the step, as far as the segments before and after allow
                const reach = Math.min(Math.abs(x - px) / 2, Math.abs(next[0] - nx) / 2, Math.max(2 * radius, 3 * Math.abs(ny - y)));
                out.push(`L ${x - into * reach} ${y}`, `C ${x} ${y}, ${x} ${ny}, ${x + into * reach} ${ny}`);
                i += 2;
                continue;
            }
        }
        const r = Math.min(radius, Math.hypot(x - px, y - py) / 2, Math.hypot(nx - x, ny - y) / 2);
        out.push(`L ${x - Math.sign(x - px) * r} ${y - Math.sign(y - py) * r}`, `Q ${x} ${y}, ${x + Math.sign(nx - x) * r} ${y + Math.sign(ny - y) * r}`);
        i += 1;
    }
    const [lx, ly] = points[points.length - 1];
    out.push(`L ${lx} ${ly}`);
    return out.join(' ');
}

function sameRect(a: Rect, b: Rect): boolean {
    return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/// Does a polyline of horizontal and vertical segments pass through the inside of a box?
function crossesBox(points: core.DataflowPoint[], box: Rect): boolean {
    for (let i = 1; i < points.length; ++i) {
        const [x0, x1] = [Math.min(points[i - 1][0], points[i][0]), Math.max(points[i - 1][0], points[i][0])];
        const [y0, y1] = [Math.min(points[i - 1][1], points[i][1]), Math.max(points[i - 1][1], points[i][1])];
        if (x0 < box.x + box.width && x1 > box.x && y0 < box.y + box.height && y1 > box.y) return true;
    }
    return false;
}

/// Where the badge of a routed edge goes: in the middle of its first segment if it is horizontal and long enough
/// and `first` is set, in the middle of its longest horizontal segment otherwise
function routeBadgeAt(points: core.DataflowPoint[], width: number, first: boolean): [number, number] {
    const length = (i: number) => (points[i][1] === points[i + 1][1] ? Math.abs(points[i + 1][0] - points[i][0]) : -1);
    let at = 0;
    if (!(first && length(0) >= width + 2 * EDGE_TRUNK_MARGIN)) {
        for (let i = 1; i + 1 < points.length; ++i) if (length(i) > length(at)) at = i;
    }
    return [(points[at][0] + points[at + 1][0]) / 2, points[at][1]];
}

/// The width of a badge with a text
function edgeBadgeWidth(text: string): number {
    return Math.max(EDGE_BADGE_MIN_WIDTH, text.length * 6 + 10);
}

/// The scene of a graph with the positions of its boxes, in the order of the scripts, then the inputs
export function buildDataflowScene(
    graph: DataflowGraph,
    positions: DataflowBoxPosition[],
    chartStatement: (script: DataflowScript) => number | null,
    config: core.DataflowLayoutConfig,
    /// Routes the edges between boxes, the edges keep their curves without it or where it has no route
    routing: DataflowRouting | null = null,
    /// Are the positions those of the dense layout, the tiles of a narrow canvas?
    dense = false,
): DataflowScene {
    const boxes: DataflowSceneBox[] = graph.scripts.map((script, index) => {
        const p = positions[index];
        const rows = script.statements.map((statement, i) => ({ statement, y: p.y + (p.rows[i] ?? 0), input: false, output: false }));
        const chartAt = dense ? null : chartStatement(script);
        const chartRow = chartAt != null ? rows[chartAt] : undefined;
        const chart = chartAt == null || chartRow == null ? null : {
            x: p.x + config.rowPadding,
            y: chartRow.y + config.rowHeight + config.rowPadding,
            width: p.width - 2 * config.rowPadding,
            height: dataflowChartHeight(p, chartAt, config),
        };
        return { script, x: p.x, y: p.y, width: p.width, height: p.height, rows, chart, input: false, output: false };
    });
    const boxOf = new Map(boxes.map(b => [b.script.scriptKey, b]));
    const inputs: DataflowSceneInput[] = graph.inputs.flatMap((input, i) => {
        const p = positions[graph.scripts.length + i];
        if (p == null) return [];
        return [{ input, x: p.x, y: p.y, width: p.width, height: p.height, rowY: p.y + (p.rows[0] ?? 0), output: false }];
    });
    const inputOf = new Map(inputs.map(i => [i.input.name, i]));
    if (dense) return { boxes, inputs, edges: denseEdges(graph, boxes, inputs, routing), bounds: sceneBounds([...boxes, ...inputs]) };

    // The table edges of a port with the same relation are a bus: they share a straight trunk out of the port with one
    // badge on it, when the nearest target on the right leaves room for it, and curve apart after it.
    const sourceOf = (edge: DataflowEdge): { key: string; end: EdgeEnd; y: number } | null => {
        if (edge.input != null) {
            const source = inputOf.get(edge.input);
            if (source == null) return null;
            return { key: `:${edge.input}`, end: source, y: source.rowY + config.rowHeight / 2 };
        }
        const from = boxOf.get(edge.from.scriptKey);
        if (from == null) return null;
        return { key: `${from.script.scriptKey}.${edge.from.statementId}`, end: from, y: portY(from, edge.from.statementId, config) };
    };
    const nearest = new Map<string, number>();
    const buses = new Map<string, number>();
    for (const edge of graph.edges) {
        const source = sourceOf(edge);
        const to = boxOf.get(edge.to.scriptKey);
        if (source == null || to == null || source.end === to) continue;
        const [x1, x2] = [outputX(source.end, config), inputX(to, config)];
        if (x2 - x1 >= 2 * EDGE_STUB) nearest.set(source.key, Math.min(nearest.get(source.key) ?? Infinity, x2));
        if (edge.kind === DataflowEdgeKind.Table) buses.set(`${source.key}:${edge.name}`, (buses.get(`${source.key}:${edge.name}`) ?? 0) + 1);
    }
    const trunkOf = (sourceKey: string, end: EdgeEnd, name: string): number | null => {
        if ((buses.get(`${sourceKey}:${name}`) ?? 0) < 2) return null;
        const x2 = nearest.get(sourceKey);
        const trunk = outputX(end, config) + edgeBadgeWidth(name) + 2 * EDGE_TRUNK_MARGIN;
        return x2 != null && x2 - trunk >= 2 * EDGE_STUB ? trunk : null;
    };
    const badged = new Set<string>();

    const edges: DataflowSceneEdge[] = [];
    // The edges between boxes that may be routed: the edge, the key of its route, its ends, and whether it is part of
    // a bus
    const routable: { edge: DataflowSceneEdge; key: string; from: EdgeEnd; fromY: number; to: EdgeEnd; toY: number; bus: boolean }[] = [];
    for (const edge of graph.edges) {
        const to = boxOf.get(edge.to.scriptKey);
        if (to == null) continue;
        if (edge.input != null) {
            const source = inputOf.get(edge.input);
            if (source == null) continue;
            const fromY = source.rowY + config.rowHeight / 2;
            const toY = portY(to, edge.to.statementId, config);
            const { path } = routeEdge(source, fromY, to, toY, config);
            source.output = true;
            const toRow = to.rows[edge.to.statementId];
            if (toRow == null) to.input = true;
            else toRow.input = true;
            const sceneEdge: DataflowSceneEdge = { key: edge.key, kind: edge.kind, from: edge.from, to: edge.to, input: edge.input, internal: false, path, badge: null };
            edges.push(sceneEdge);
            const key = dataflowRouteKey(nodeKeyOfInput(edge.input), edge.from.statementId, nodeKeyOfScript(to.script.scriptKey), edge.to.statementId);
            routable.push({ edge: sceneEdge, key, from: source, fromY, to, toY, bus: false });
            continue;
        }
        const from = boxOf.get(edge.from.scriptKey);
        if (from == null) continue;
        const internal = from === to;
        const fromY = portY(from, edge.from.statementId, config);
        const toY = portY(to, edge.to.statementId, config);
        const sourceKey = `${from.script.scriptKey}.${edge.from.statementId}`;
        const trunk = internal || edge.kind !== DataflowEdgeKind.Table ? null : trunkOf(sourceKey, from, edge.name);
        let path: string;
        let middle: [number, number] = [0, 0];
        if (internal) {
            path = internalEdgePath(from, fromY, toY, Math.abs(edge.to.statementId - edge.from.statementId), config);
        } else {
            ({ path, middle } = routeEdge(from, fromY, to, toY, config, trunk));
        }
        // The rows have their own ports
        const fromRow = from.rows[edge.from.statementId];
        const toRow = to.rows[edge.to.statementId];
        if (fromRow == null) from.output = true;
        else if (internal) fromRow.input = true;
        else fromRow.output = true;
        if (toRow == null) to.input = true;
        else toRow.input = true;
        let badge: DataflowSceneEdge['badge'] = null;
        if (edge.kind === DataflowEdgeKind.Table && !internal && edge.name.length > 0) {
            const bus = `${sourceKey}:${edge.name}`;
            if (trunk != null) {
                if (!badged.has(bus)) {
                    badged.add(bus);
                    badge = { x: (outputX(from, config) + trunk) / 2, y: fromY, width: edgeBadgeWidth(edge.name), text: edge.name };
                }
            } else {
                badge = { x: middle[0], y: middle[1], width: edgeBadgeWidth(edge.name), text: edge.name };
            }
        }
        const sceneEdge: DataflowSceneEdge = { key: edge.key, kind: edge.kind, from: edge.from, to: edge.to, input: null, internal, path, badge };
        edges.push(sceneEdge);
        if (!internal) {
            const key = dataflowRouteKey(nodeKeyOfScript(from.script.scriptKey), edge.from.statementId, nodeKeyOfScript(to.script.scriptKey), edge.to.statementId);
            routable.push({ edge: sceneEdge, key, from, fromY, to, toY, bus: trunk != null });
        }
    }

    // Edges between boxes follow the routes of the layout while those still fit, the router routes the others around
    // the boxes. Routes are drawn with rounded corners from the port of the source row to the port of the target row.
    if (routing != null && routable.length > 0) {
        const obstacles: EdgeEnd[] = [...boxes, ...inputs];
        const pending: { r: (typeof routable)[number]; from: core.DataflowPoint; to: core.DataflowPoint }[] = [];
        const routed: { r: (typeof routable)[number]; points: core.DataflowPoint[] }[] = [];
        for (const r of routable) {
            const from: core.DataflowPoint = [r.from.x + r.from.width, r.fromY];
            const to: core.DataflowPoint = [r.to.x, r.toY];
            const laidOut = routing.laidOut.get(r.key);
            const fits = laidOut != null
                && sameRect(laidOut.from, r.from) && sameRect(laidOut.to, r.to)
                && laidOut.points[0][0] === from[0] && laidOut.points[0][1] === from[1]
                && laidOut.points[laidOut.points.length - 1][0] === to[0] && laidOut.points[laidOut.points.length - 1][1] === to[1]
                && !obstacles.some(b => b !== r.from && b !== r.to && crossesBox(laidOut.points, b));
            if (fits) routed.push({ r, points: laidOut.points });
            else pending.push({ r, from, to });
        }
        if (pending.length > 0) {
            const routes = routing.route(obstacles.map(b => ({ x: b.x, y: b.y, width: b.width, height: b.height })), pending.map(p => ({ from: p.from, to: p.to })));
            pending.forEach((p, i) => {
                const points = routes[i];
                if (points != null) routed.push({ r: p.r, points });
            });
        }
        const busBadged = new Set<string>();
        for (const { r, points } of routed) {
            const path: core.DataflowPoint[] = [[outputX(r.from, config), r.fromY], ...points, [inputX(r.to, config), r.toY]];
            r.edge.path = orthogonalPath(path, ROUTE_CORNER_RADIUS);
            if (r.edge.badge != null || (r.bus && r.edge.kind === DataflowEdgeKind.Table)) {
                const name = r.edge.badge?.text ?? '';
                if (r.bus) {
                    // One badge per bus, on the first edge of the bus that is routed
                    const bus = `${r.key.split('>')[0]}:${name}`;
                    if (busBadged.has(bus) || name.length === 0) {
                        r.edge.badge = null;
                        continue;
                    }
                    busBadged.add(bus);
                }
                const width = edgeBadgeWidth(name);
                const [x, y] = routeBadgeAt(path, width, r.bus);
                r.edge.badge = { x, y, width, text: name };
            }
        }
    }

    return { boxes, inputs, edges, bounds: sceneBounds([...boxes, ...inputs]) };
}

/// The bounds of boxes
function sceneBounds(rects: Rect[]): Rect {
    let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const box of rects) {
        minX = Math.min(minX, box.x);
        minY = Math.min(minY, box.y);
        maxX = Math.max(maxX, box.x + box.width);
        maxY = Math.max(maxY, box.y + box.height);
    }
    return rects.length === 0 ? { x: 0, y: 0, width: 0, height: 0 } : { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/// The edges of the tiles of the dense layout: an edge between tiles runs from the middle of the bottom of the source
/// to the middle of the top of the target, along the route of the layout, or a curve without one. A tile has no rows
/// and no badges, the ports of a tile are its box. The edges inside a box have no path, a tile draws none, but the
/// lineage walks through them like on a wide canvas.
function denseEdges(graph: DataflowGraph, boxes: DataflowSceneBox[], inputs: DataflowSceneInput[], routing: DataflowRouting | null): DataflowSceneEdge[] {
    const boxOf = new Map(boxes.map(b => [b.script.scriptKey, b]));
    const inputOf = new Map(inputs.map(i => [i.input.name, i]));
    const edges: DataflowSceneEdge[] = [];
    for (const edge of graph.edges) {
        const to = boxOf.get(edge.to.scriptKey);
        const from = edge.input != null ? inputOf.get(edge.input) : boxOf.get(edge.from.scriptKey);
        if (to == null || from == null) continue;
        if (from === to) {
            edges.push({ key: edge.key, kind: edge.kind, from: edge.from, to: edge.to, input: null, internal: true, path: '', badge: null });
            continue;
        }
        if ('output' in from) from.output = true;
        to.input = true;
        const fromKey = edge.input != null ? nodeKeyOfInput(edge.input) : nodeKeyOfScript(edge.from.scriptKey);
        const key = dataflowRouteKey(fromKey, edge.from.statementId, nodeKeyOfScript(edge.to.scriptKey), edge.to.statementId);
        const start: core.DataflowPoint = [from.x + from.width / 2, from.y + from.height];
        const end: core.DataflowPoint = [to.x + to.width / 2, to.y];
        const laidOut = routing?.laidOut.get(key);
        let path: string;
        if (laidOut != null && sameRect(laidOut.from, from) && sameRect(laidOut.to, to)) {
            path = orthogonalPath(laidOut.points, ROUTE_CORNER_RADIUS);
        } else {
            const d = Math.max(EDGE_CURVE, Math.abs(end[1] - start[1]) / 2);
            path = `M ${start[0]} ${start[1]} C ${start[0]} ${start[1] + d}, ${end[0]} ${end[1] - d}, ${end[0]} ${end[1]}`;
        }
        edges.push({ key: edge.key, kind: edge.kind, from: edge.from, to: edge.to, input: edge.input, internal: false, path, badge: null });
    }
    return edges;
}

/// What is selected on the canvas: a box, or a statement of it, or an input
export interface DataflowSelection {
    scriptKey: number;
    statementId: number | null;
    /// The selected input, the script key is `INPUT_PORT_SCRIPT_KEY` then
    input?: string;
}

/// The edges of a selection: of the selected statement, or of every statement of the selected box, or of the input
export function selectedEdges(scene: DataflowScene, selection: DataflowSelection | null): DataflowSceneEdge[] {
    if (selection == null) return [];
    if (selection.input != null) return scene.edges.filter(edge => edge.input === selection.input);
    const touches = (port: DataflowPort) => port.scriptKey === selection.scriptKey
        && (selection.statementId == null || port.statementId === selection.statementId);
    return scene.edges.filter(edge => touches(edge.from) || touches(edge.to));
}

/// The lineage of a selection: the edges, scripts and inputs that it reads, directly or through others, and those that
/// read it. The walk follows the edges of the scene from statement to statement, so a box reads only what its
/// statements read; a selected box starts from all its statements. Null without a selection.
export interface DataflowLineage {
    edges: ReadonlySet<DataflowSceneEdge>;
    scripts: ReadonlySet<number>;
    inputs: ReadonlySet<string>;
}

export function dataflowLineage(scene: DataflowScene, selection: DataflowSelection | null): DataflowLineage | null {
    if (selection == null) return null;
    const sourceOf = (edge: DataflowSceneEdge) => (edge.input != null ? `:${edge.input}` : `${edge.from.scriptKey}.${edge.from.statementId}`);
    const targetOf = (edge: DataflowSceneEdge) => `${edge.to.scriptKey}.${edge.to.statementId}`;
    const selected = (port: string) => (selection.input != null
        ? port === `:${selection.input}`
        : selection.statementId != null
          ? port === `${selection.scriptKey}.${selection.statementId}`
          : port.startsWith(`${selection.scriptKey}.`));
    const edges = new Set<DataflowSceneEdge>();
    const reached = new Set<string>();
    // Downstream along the edges, then upstream against them, until nothing new is reached
    for (const [near, far] of [[sourceOf, targetOf], [targetOf, sourceOf]] as const) {
        const walked = new Set<string>();
        let grown = true;
        while (grown) {
            grown = false;
            for (const edge of scene.edges) {
                const at = near(edge);
                if (!selected(at) && !walked.has(at)) continue;
                edges.add(edge);
                const next = far(edge);
                if (!walked.has(next)) {
                    walked.add(next);
                    grown = true;
                }
            }
        }
        for (const port of walked) reached.add(port);
    }
    const scripts = new Set<number>();
    const inputs = new Set<string>();
    if (selection.input != null) inputs.add(selection.input);
    else scripts.add(selection.scriptKey);
    for (const port of reached) {
        if (port.startsWith(':')) inputs.add(port.slice(1));
        else scripts.add(Number(port.slice(0, port.indexOf('.'))));
    }
    return { edges, scripts, inputs };
}

/// The neighbors of a script or an input on the canvas: the scripts and inputs that it reads directly and the scripts
/// that read it, in the order of the edges, each once
export interface DataflowNeighbors {
    reads: DataflowNeighbor[];
    readBy: DataflowNeighbor[];
}

/// A script by its key, or an input by its name
export type DataflowNeighbor = { scriptKey: number; input?: undefined } | { input: string; scriptKey?: undefined };

export function dataflowNeighbors(scene: DataflowScene, node: { scriptKey: number } | { input: string }): DataflowNeighbors {
    const reads: DataflowNeighbor[] = [];
    const readBy: DataflowNeighbor[] = [];
    const seen = new Set<string>();
    const add = (list: DataflowNeighbor[], neighbor: DataflowNeighbor, side: string) => {
        const key = `${side}${neighbor.input != null ? `:${neighbor.input}` : neighbor.scriptKey}`;
        if (seen.has(key)) return;
        seen.add(key);
        list.push(neighbor);
    };
    for (const edge of scene.edges) {
        if (edge.internal) continue;
        const fromThis = 'input' in node ? edge.input === node.input : edge.input == null && edge.from.scriptKey === node.scriptKey;
        const toThis = 'scriptKey' in node && edge.to.scriptKey === node.scriptKey;
        if (fromThis) add(readBy, { scriptKey: edge.to.scriptKey }, '>');
        if (toThis) add(reads, edge.input != null ? { input: edge.input } : { scriptKey: edge.from.scriptKey }, '<');
    }
    return { reads, readBy };
}

/// The transform that fits a scene into a viewport: centered, at most at its real size and at least at `minScale`, a
/// scene that is larger at `minScale` from its top left corner
export function fitDataflowScene(bounds: Rect, viewportWidth: number, viewportHeight: number, padding = 32, minScale = 0.25): { x: number; y: number; scale: number } {
    if (bounds.width <= 0 || bounds.height <= 0) return { x: padding, y: padding, scale: 1 };
    const scale = Math.max(minScale, Math.min(1, (viewportWidth - 2 * padding) / bounds.width, (viewportHeight - 2 * padding) / bounds.height));
    // A scene larger than the viewport at the least scale starts at its top left corner, the rest pans into view
    const x = Math.max(padding, (viewportWidth - bounds.width * scale) / 2) - bounds.x * scale;
    const y = Math.max(padding, (viewportHeight - bounds.height * scale) / 2) - bounds.y * scale;
    return { x, y, scale };
}

/// The shift along one axis that moves a span into the space between `low` and `high`, as little as possible. A span
/// larger than the space shows its start.
function revealShift(start: number, size: number, low: number, high: number): number {
    if (start >= low && start + size <= high) return 0;
    if (start < low || size > high - low) return low - start;
    return high - (start + size);
}

/// The translation of the canvas that shows a box in the viewport at the same scale, moving the canvas as little as
/// possible, or null when the box shows already. The prompt covers `bottomInset` at the bottom of the viewport.
export function revealDataflowBox(box: Rect, transform: { x: number; y: number; k: number }, viewportWidth: number, viewportHeight: number, bottomInset = 0, padding = 32): { x: number; y: number } | null {
    const { x, y, k } = transform;
    const dx = revealShift(box.x * k + x, box.width * k, padding, viewportWidth - padding);
    const dy = revealShift(box.y * k + y, box.height * k, padding, viewportHeight - bottomInset - padding);
    return dx === 0 && dy === 0 ? null : { x: x + dx, y: y + dy };
}

