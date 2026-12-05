import * as core from '@akohn/dashql';
import { beforeAll, describe, expect, it } from 'vitest';

import { DataflowEdgeKind, type DataflowGraph, type DataflowScript } from './dataflow_graph.js';
import {
    buildDataflowScene,
    dataflowLineage,
    dataflowNeighbors,
    dataflowRouteKey,
    dataflowChartHeight,
    dataflowLayoutInput,
    fitDataflowScene,
    nodeKeyOfScript,
    revealDataflowBox,
    resizeDataflowBox,
    selectedEdges,
    type DataflowRouting,
} from './dataflow_scene.js';
import { loadDataflowModule } from './dataflow_module.js';

/// The sizes of the canvas, from the layout, and its router
let config: core.DataflowLayoutConfig;
let routing: DataflowRouting;
beforeAll(async () => {
    const layout = await loadDataflowModule();
    config = layout.config;
    // Without routes of a layout, the router routes every edge between boxes
    routing = { laidOut: new Map(), route: (boxes, edges) => layout.routeDataflowEdges(boxes, edges) };
});

const SELECT = core.buffers.parser.StatementType.SELECT;
/// The size of a tile of the dense layout, of a chart and of the box of an input, as the layout makes them
const [TILE_WIDTH, TILE_HEIGHT, CHART_HEIGHT, INPUT_BOX_WIDTH] = [160, 56, 200, 200];

function script(scriptKey: number, statements: number): DataflowScript {
    return {
        scriptKey,
        fileName: `${scriptKey}.sql`,
        connectionId: 'main',
        statements: Array.from({ length: statements }, (_, i) => ({ statementId: i, statementType: SELECT, target: null, from: 0, to: 1, label: `s${i}` })),
        current: true,
    };
}

const GRAPH: DataflowGraph = {
    scripts: [script(1, 2), script(2, 1)],
    inputs: [], connections: [],
    edges: [
        { key: 'a', from: { scriptKey: 1, statementId: 0 }, to: { scriptKey: 1, statementId: 1 }, kind: DataflowEdgeKind.Table, name: 't', input: null, connection: null },
        { key: 'b', from: { scriptKey: 1, statementId: 1 }, to: { scriptKey: 2, statementId: 0 }, kind: DataflowEdgeKind.Table, name: 't', input: null, connection: null },
    ],
};

// Positions like the core lays them out: header 32, padding 8, rows of 32
const POSITIONS = [
    { x: 0, y: 0, width: 280, height: 120, rows: [40, 72] },
    { x: 376, y: 32, width: 280, height: 80, rows: [40] },
];

/// The first point of a path
function start(path: string): [number, number] {
    const [, x, y] = path.split(/\s+/);
    return [Number(x), Number(y)];
}

/// The y of the port of a row at `rowTop` in a box at `boxY`, the middle of the row
function portY(boxY: number, rowTop: number): number {
    return boxY + rowTop + config.rowHeight / 2;
}

/// The x of the output port of a box, inside its right border
function outX(box: { x: number; width: number }): number {
    return box.x + box.width - config.rowPadding;
}

/// The x of the input port of a box, inside its left border
function inX(box: { x: number }): number {
    return box.x + config.rowPadding;
}

describe('dataflow scene', () => {
    it('passes the edges between boxes to the layout', () => {
        const input = dataflowLayoutInput(GRAPH, s => (s.scriptKey === 2 ? { x: 1, y: 2 } : null), () => null);
        expect(input.boxes.map(b => [b.statements, b.hint ?? null])).toEqual([[2, null], [1, { x: 1, y: 2 }]]);
        const dropped = dataflowLayoutInput(GRAPH, s => (s.scriptKey === 2 ? { x: 1, y: 2, dropped: true } : null), () => null);
        expect(dropped.boxes[1]).toMatchObject({ hint: { x: 1, y: 2 }, dropped: true });
        expect(input.edges).toEqual([{ fromBox: 0, fromStatement: 1, toBox: 1, toStatement: 0 }]);
    });

    it('draws the edges between boxes along the routes of the layout while their boxes stay', () => {
        const key = dataflowRouteKey(nodeKeyOfScript(1), 1, nodeKeyOfScript(2), 0);
        const laidOut = new Map([[key, { from: { x: 0, y: 0, width: 280, height: 120 }, to: { x: 376, y: 32, width: 280, height: 80 }, points: [[280, 88], [376, 88]] as core.DataflowPoint[] }]]);
        const requests: core.DataflowRouteEdge[][] = [];
        const route = (_: unknown, edges: core.DataflowRouteEdge[]) => {
            requests.push(edges);
            return edges.map(e => [e.from, [328, e.from[1]], [328, e.to[1]], e.to] as core.DataflowPoint[]);
        };
        const scene = buildDataflowScene(GRAPH, POSITIONS, () => null, config, { laidOut, route });
        // From the port of the source row along the route of the layout to the port of the target row, nothing routed
        const y = portY(0, 72);
        expect(requests).toEqual([]);
        expect(start(scene.edges[1].path)).toEqual([outX(POSITIONS[0]), y]);
        expect(scene.edges[1].path.endsWith(`${inX(POSITIONS[1])} ${y}`)).toBe(true);
        expect(scene.edges[1].path).not.toContain('C');
        expect(scene.edges[1].badge).toMatchObject({ x: 328, y, text: 't' });

        // The target moved: the router routes the edge around the boxes, with rounded corners
        const moved = [POSITIONS[0], { ...POSITIONS[1], y: 64 }];
        const rerouted = buildDataflowScene(GRAPH, moved, () => null, config, { laidOut, route });
        const movedY = portY(64, 40);
        expect(requests).toEqual([[{ from: [280, y], to: [376, movedY] }]]);
        expect(rerouted.edges[1].path).toContain(`Q 328 ${y}`);
        expect(rerouted.edges[1].path).toContain(`Q 328 ${movedY}`);
        expect(rerouted.edges[1].path.endsWith(`${inX(POSITIONS[1])} ${movedY}`)).toBe(true);

        // A box moved onto the route of the layout also routes the edge again
        const blocker: DataflowGraph = { ...GRAPH, scripts: [...GRAPH.scripts, script(3, 1)] };
        const blocked = buildDataflowScene(blocker, [...POSITIONS, { x: 300, y: 70, width: 40, height: 40, rows: [0] }], () => null, config, { laidOut, route });
        expect(requests[1]).toEqual([{ from: [280, y], to: [376, y] }]);
        expect(blocked.edges[1].path).toBe(`M ${outX(POSITIONS[0])} ${y} L ${inX(POSITIONS[1])} ${y}`);

        // A small step is one smooth bend
        const step = (_: unknown, edges: core.DataflowRouteEdge[]) => edges.map(e => [e.from, [328, e.from[1]], [328, e.to[1]], e.to] as core.DataflowPoint[]);
        const nudged = [POSITIONS[0], { ...POSITIONS[1], y: 40 }];
        const smooth = buildDataflowScene(GRAPH, nudged, () => null, config, { laidOut: new Map(), route: step });
        expect(start(smooth.edges[1].path)).toEqual([outX(POSITIONS[0]), y]);
        expect(smooth.edges[1].path.endsWith(`${inX(POSITIONS[1])} ${portY(40, 40)}`)).toBe(true);
        expect(smooth.edges[1].path.match(/C/g)).toHaveLength(1);
        expect(smooth.edges[1].path).not.toContain('Q');
    });

    it('draws edges between statement rows, inside a box along its rows', () => {
        const scene = buildDataflowScene(GRAPH, POSITIONS, () => null, config, routing);
        const [internal, between] = scene.edges;
        expect(internal.internal).toBe(true);
        // From the left border of the rows of the box
        expect(start(internal.path)).toEqual([inX(POSITIONS[0]), portY(0, 40)]);
        expect(between.internal).toBe(false);
        // From the right border of the second row of the first box
        expect(start(between.path)).toEqual([outX(POSITIONS[0]), portY(0, 72)]);
        expect(between.badge?.text).toBe('t');
        expect(scene.boxes[0].rows.map(r => [r.input, r.output])).toEqual([[true, false], [true, true]]);
        expect(scene.boxes[1].rows.map(r => [r.input, r.output])).toEqual([[true, false]]);
        expect(scene.bounds).toEqual({ x: 0, y: 0, width: POSITIONS[1].x + POSITIONS[1].width, height: POSITIONS[0].height });
    });

    it('passes the size of a resized box to the layout', () => {
        const input = dataflowLayoutInput(GRAPH, () => null, () => 0, () => null, s => (s.scriptKey === 1 ? { width: 400, chartHeight: 96 } : null));
        expect(input.boxes.map(b => [b.width, b.chartHeight])).toEqual([[400, 96], [undefined, undefined]]);
    });

    it('takes the height of a chart from the layout and resizes it', () => {
        // Three rows, a chart of 96 below the first one
        const chartTop = 40 + config.rowHeight + config.rowPadding;
        const rows = [40, chartTop + 96, chartTop + 96 + config.rowHeight];
        const p = { x: 0, y: 0, width: 280, height: rows[2] + config.rowHeight + config.rowPadding, rows };
        expect(dataflowChartHeight(p, 0, config)).toBe(96);
        const resized = resizeDataflowBox(p, 0, 400, 200, config);
        const grown = 200 - 96;
        expect(resized).toEqual({ x: 0, y: 0, width: 400, height: p.height + grown, rows: [40, rows[1] + grown, rows[2] + grown] });
        expect(dataflowChartHeight(resized, 0, config)).toBe(200);
        // A box without a chart only changes its width
        expect(resizeDataflowBox(p, null, 320, 200, config)).toEqual({ ...p, width: 320 });
        // A chart below the last row reaches down to the padding of the box
        const tall = { ...POSITIONS[0], height: 72 + config.rowHeight + config.rowPadding + 104 + config.rowPadding };
        const scene = buildDataflowScene(GRAPH, [tall, POSITIONS[1]], s => (s.scriptKey === 1 ? 1 : null), config, routing);
        expect(scene.boxes[0].chart?.height).toBe(104);
    });

    it('places the chart below the visualized statement', () => {
        // The layout makes room for the chart of the default height below the row
        const withChart = [POSITIONS[0], { ...POSITIONS[1], height: 40 + config.rowHeight + config.rowPadding + CHART_HEIGHT + config.rowPadding }];
        const scene = buildDataflowScene(GRAPH, withChart, s => (s.scriptKey === 2 ? 0 : null), config, routing);
        expect(scene.boxes[1].chart).toEqual({
            x: inX(POSITIONS[1]),
            y: POSITIONS[1].y + 40 + config.rowHeight + config.rowPadding,
            width: POSITIONS[1].width - 2 * config.rowPadding,
            height: CHART_HEIGHT,
        });
        expect(scene.boxes[0].chart).toBeNull();
    });

    it('selects the edges of a statement or of a box', () => {
        const scene = buildDataflowScene(GRAPH, POSITIONS, () => null, config, routing);
        expect(selectedEdges(scene, { node: { scriptKey: 1 }, statementId: 0 }).map(e => e.key)).toEqual(['a']);
        expect(selectedEdges(scene, { node: { scriptKey: 1 }, statementId: null }).map(e => e.key)).toEqual(['a', 'b']);
        expect(selectedEdges(scene, null)).toEqual([]);
    });

    it('follows the lineage of a selection through the edges, upstream and downstream', () => {
        const type = { kind: core.buffers.analyzer.SqlTypeKind.INT4, sql: 'integer', arrayDimensions: 0, withTimeZone: false, cast: true, known: true };
        // 1.0 -> 1.1 -> 2.0 -> 3.0, an input into 3, and a script 4 that only 1.0 feeds
        const edge = (key: string, from: [number, number], to: [number, number]) => ({ key, from: { scriptKey: from[0], statementId: from[1] }, to: { scriptKey: to[0], statementId: to[1] }, kind: DataflowEdgeKind.Table, name: 't', input: null, connection: null });
        const graph: DataflowGraph = {
            scripts: [script(1, 2), script(2, 1), script(3, 1), script(4, 1), script(5, 1)],
            inputs: [{ name: 'min', type }], connections: [],
            edges: [
                ...GRAPH.edges,
                edge('c', [2, 0], [3, 0]),
                edge('d', [1, 0], [4, 0]),
                { key: 'i', from: { scriptKey: -1, statementId: 0 }, to: { scriptKey: 3, statementId: 0 }, kind: DataflowEdgeKind.Input, name: 'min', input: 'min', connection: null },
            ],
        };
        const positions = [...graph.scripts.map((_, i) => ({ x: i * 400, y: 0, width: 280, height: 80, rows: [40, 72] })), { x: 0, y: 400, width: 200, height: 80, rows: [40] }];
        const scene = buildDataflowScene(graph, positions, () => null, config, routing);
        const keys = (s: ReturnType<typeof dataflowLineage>) => [[...s!.edges].map(e => e.key).sort(), [...s!.scripts].sort(), [...s!.inputs]];
        // A box reads what its statements read and is read by what reads them, through other boxes too
        expect(keys(dataflowLineage(scene, { node: { scriptKey: 2 }, statementId: null }))).toEqual([['a', 'b', 'c'], [1, 2, 3], []]);
        // The input reaches what reads it, 3 reads the input and what 2 hands it
        expect(keys(dataflowLineage(scene, { node: { input: 'min' }, statementId: null }))).toEqual([['i'], [3], ['min']]);
        expect(keys(dataflowLineage(scene, { node: { scriptKey: 3 }, statementId: null }))).toEqual([['a', 'b', 'c', 'i'], [1, 2, 3], ['min']]);
        // A statement follows only its own edges: 1.1 reads 1.0 but not what 1.0 hands to 4
        expect(keys(dataflowLineage(scene, { node: { scriptKey: 1 }, statementId: 1 }))).toEqual([['a', 'b', 'c'], [1, 2, 3], []]);
        expect(keys(dataflowLineage(scene, { node: { scriptKey: 5 }, statementId: null }))).toEqual([[], [5], []]);
        expect(dataflowLineage(scene, null)).toBeNull();
        // The neighbors of a script: what it reads directly and what reads it, each once
        expect(dataflowNeighbors(scene, { scriptKey: 3 })).toEqual({ reads: [{ scriptKey: 2 }, { input: 'min' }], readBy: [] });
        expect(dataflowNeighbors(scene, { scriptKey: 1 })).toEqual({ reads: [], readBy: [{ scriptKey: 2 }, { scriptKey: 4 }] });
        expect(dataflowNeighbors(scene, { input: 'min' })).toEqual({ reads: [], readBy: [{ scriptKey: 3 }] });
    });

    it('lays out a connection after the inputs and follows the lineage from the statements that read its tables', () => {
        const type = { kind: core.buffers.analyzer.SqlTypeKind.INT4, sql: 'integer', arrayDimensions: 0, withTimeZone: false, cast: true, known: true };
        // The connection feeds 1.0, which hands its rows on to 2.0, the input feeds 2.0 too
        const graph: DataflowGraph = {
            ...GRAPH,
            inputs: [{ name: 'min', type }],
            connections: [{ connectionId: 'warehouse' }],
            edges: [
                ...GRAPH.edges,
                { key: 'i', from: { scriptKey: -1, statementId: 0 }, to: { scriptKey: 2, statementId: 0 }, kind: DataflowEdgeKind.Input, name: 'min', input: 'min', connection: null },
                { key: 'w', from: { scriptKey: -1, statementId: 0 }, to: { scriptKey: 1, statementId: 0 }, kind: DataflowEdgeKind.Connection, name: 'orders', input: null, connection: 'warehouse' },
            ],
        };
        const input = dataflowLayoutInput(graph, () => null, () => null, () => null, () => null, () => ({ x: 8, y: 400 }));
        // The scripts, the input, then the connection
        expect(input.boxes[3]).toEqual({ statements: 1, input: true, hint: { x: 8, y: 400 } });
        expect(input.edges).toContainEqual({ fromBox: 3, fromStatement: 0, toBox: 0, toStatement: 0 });
        const positions = [
            { ...POSITIONS[0], x: 296 },
            { ...POSITIONS[1], x: 672 },
            { x: 0, y: 200, width: INPUT_BOX_WIDTH, height: 80, rows: [40] },
            { x: 0, y: 400, width: INPUT_BOX_WIDTH, height: 80, rows: [40] },
        ];
        const scene = buildDataflowScene(graph, positions, () => null, config, routing);
        expect(scene.connections.map(c => [c.connection.connectionId, c.rowY, c.output])).toEqual([['warehouse', 440, true]]);
        const edge = scene.edges.find(e => e.key === 'w')!;
        expect(edge.connection).toBe('warehouse');
        expect(start(edge.path)).toEqual([outX(positions[3]), portY(400, 40)]);
        expect(scene.boxes[0].rows[0].input).toBe(true);
        expect(selectedEdges(scene, { node: { connection: 'warehouse' }, statementId: null }).map(e => e.key)).toEqual(['w']);
        // The connection reaches every statement that reads what it provides, the input stays out
        const lineage = dataflowLineage(scene, { node: { connection: 'warehouse' }, statementId: null })!;
        expect([...lineage.edges].map(e => e.key).sort()).toEqual(['a', 'b', 'w']);
        expect([...lineage.scripts].sort()).toEqual([1, 2]);
        expect([...lineage.connections]).toEqual(['warehouse']);
        expect([...lineage.inputs]).toEqual([]);
        // A script reads the connection, the connection is read by the script
        expect(dataflowNeighbors(scene, { scriptKey: 1 }).reads).toEqual([{ connection: 'warehouse' }]);
        expect(dataflowNeighbors(scene, { connection: 'warehouse' })).toEqual({ reads: [], readBy: [{ scriptKey: 1 }] });
        expect(scene.bounds.y + scene.bounds.height).toBe(480);
    });

    it('draws the tiles of the dense layout with edges from the bottom of a tile to the top of the next', () => {
        const tile = (x: number, y: number) => ({ x, y, width: TILE_WIDTH, height: TILE_HEIGHT, rows: [0, 0] });
        const positions = [tile(0, 0), tile(0, 104)];
        const key = dataflowRouteKey(nodeKeyOfScript(1), 1, nodeKeyOfScript(2), 0);
        const middle = TILE_WIDTH / 2;
        const laidOut = new Map([[key, { from: { x: 0, y: 0, width: TILE_WIDTH, height: TILE_HEIGHT }, to: { x: 0, y: 104, width: TILE_WIDTH, height: TILE_HEIGHT }, points: [[middle, TILE_HEIGHT], [middle, 104]] as core.DataflowPoint[] }]]);
        const route = () => { throw new Error('the dense layout routes no edges'); };
        const scene = buildDataflowScene(GRAPH, positions, () => 0, config, { laidOut, route }, true);
        // No charts, no badges, the edge inside a box has no path
        expect(scene.boxes.map(b => b.chart)).toEqual([null, null]);
        expect(scene.edges.map(e => [e.key, e.internal, e.path, e.badge])).toEqual([
            ['a', true, '', null],
            ['b', false, `M ${middle} ${TILE_HEIGHT} L ${middle} 104`, null],
        ]);
    });

    it('follows the lineage of the dense layout through the edges inside a box', () => {
        // 3.0 -> 1.0 -> 1.1 -> 2.0: the chain passes the edge inside the box of 1
        const graph: DataflowGraph = {
            scripts: [...GRAPH.scripts, script(3, 1)],
            inputs: [], connections: [],
            edges: [
                ...GRAPH.edges,
                { key: 'c', from: { scriptKey: 3, statementId: 0 }, to: { scriptKey: 1, statementId: 0 }, kind: DataflowEdgeKind.Table, name: 'raw', input: null, connection: null },
            ],
        };
        const tile = (y: number) => ({ x: 0, y, width: TILE_WIDTH, height: TILE_HEIGHT, rows: [0, 0] });
        const scene = buildDataflowScene(graph, [tile(104), tile(208), tile(0)], () => null, config, routing, true);
        const lineage = dataflowLineage(scene, { node: { scriptKey: 3 }, statementId: null });
        expect([...lineage!.scripts].sort()).toEqual([1, 2, 3]);
        expect([...lineage!.edges].map(e => e.key).sort()).toEqual(['a', 'b', 'c']);
    });

    it('lays out an input as a box of one row and routes its edges from the row', () => {
        const type = { kind: core.buffers.analyzer.SqlTypeKind.INT4, sql: 'integer', arrayDimensions: 0, withTimeZone: false, cast: true, known: true };
        const graph: DataflowGraph = {
            ...GRAPH,
            inputs: [{ name: 'min', type }], connections: [],
            edges: [
                ...GRAPH.edges,
                { key: 'i', from: { scriptKey: -1, statementId: 0 }, to: { scriptKey: 2, statementId: 0 }, kind: DataflowEdgeKind.Input, name: 'min', input: 'min', connection: null },
            ],
        };
        const input = dataflowLayoutInput(graph, () => null, () => null, () => ({ x: 8, y: 16 }));
        expect(input.boxes[2]).toEqual({ statements: 1, input: true, hint: { x: 8, y: 16 } });
        expect(input.edges).toContainEqual({ fromBox: 2, fromStatement: 0, toBox: 1, toStatement: 0 });
        const positions = [{ ...POSITIONS[0], x: 296 }, { ...POSITIONS[1], x: 672 }, { x: 0, y: 200, width: INPUT_BOX_WIDTH, height: 80, rows: [40] }];
        const scene = buildDataflowScene(graph, positions, () => null, config, routing);
        expect(scene.inputs.map(i => [i.input.name, i.rowY, i.output])).toEqual([['min', 240, true]]);
        const edge = scene.edges.find(e => e.key === 'i')!;
        expect(start(edge.path)).toEqual([outX(positions[2]), portY(200, 40)]);
        expect(scene.boxes[1].rows[0].input).toBe(true);
        expect(selectedEdges(scene, { node: { input: 'min' }, statementId: null }).map(e => e.key)).toEqual(['i']);
        // A selected script highlights the edges of its inputs
        expect(selectedEdges(scene, { node: { scriptKey: 2 }, statementId: null }).map(e => e.key)).toEqual(['b', 'i']);
    });

    it('gives the table edges of a port with the same relation one badge, on the first segment', () => {
        // A base box and five consumers in a grid of three columns, like the core lays them out
        const graph: DataflowGraph = {
            scripts: [script(1, 1), ...[2, 3, 4, 5, 6].map(key => script(key, 1))],
            inputs: [], connections: [],
            edges: [2, 3, 4, 5, 6].map(key => ({
                key: `e${key}`,
                from: { scriptKey: 1, statementId: 0 },
                to: { scriptKey: key, statementId: 0 },
                kind: DataflowEdgeKind.Table,
                name: 'base',
                input: null, connection: null,
            })),
        };
        const cell = (x: number, y: number) => ({ x, y, width: 280, height: 288, rows: [40] });
        const positions = [{ x: 0, y: 0, width: 280, height: 80, rows: [40] }, cell(376, 0), cell(688, 0), cell(1000, 0), cell(376, 320), cell(688, 320)];
        const scene = buildDataflowScene(graph, positions, () => null, config, routing);
        const [x1, y1] = [outX(positions[0]), portY(0, 40)];
        // Every edge starts at the port of the base row and ends at the port of its consumer
        for (const [i, edge] of scene.edges.entries()) {
            expect(start(edge.path)).toEqual([x1, y1]);
            expect(edge.path.endsWith(`${inX(positions[i + 1])} ${portY(positions[i + 1].y, 40)}`)).toBe(true);
        }
        // One badge for the bus, on the segment out of the port
        const badges = scene.edges.map(e => e.badge).filter(b => b != null);
        expect(badges).toEqual([expect.objectContaining({ y: y1, text: 'base' })]);
        expect(badges[0].x).toBeGreaterThan(x1);
        expect(badges[0].x).toBeLessThan(inX(positions[1]));
    });

    it('fits a scene into a viewport at most at its real size', () => {
        expect(fitDataflowScene({ x: 0, y: 0, width: 100, height: 100 }, 1000, 1000)).toEqual({ x: 450, y: 450, scale: 1 });
        const fit = fitDataflowScene({ x: 0, y: 0, width: 2000, height: 100 }, 1064, 600);
        expect(fit.scale).toBe(0.5);
        // At the least scale a larger scene starts at its top left corner
        expect(fitDataflowScene({ x: 100, y: 50, width: 4000, height: 3000 }, 1064, 600, 32, 0.6)).toEqual({ x: 32 - 60, y: 32 - 30, scale: 0.6 });
    });

    it('moves the canvas as little as possible to show a box above the prompt', () => {
        const box = { x: 100, y: 100, width: 200, height: 100 };
        // Shows already
        expect(revealDataflowBox(box, { x: 0, y: 0, k: 1 }, 1000, 600)).toBeNull();
        // Right of the viewport and behind the prompt at the bottom, at half the scale
        const far = { x: 2000, y: 1000, width: 200, height: 100 };
        expect(revealDataflowBox(far, { x: 0, y: 0, k: 0.5 }, 1000, 600, 100)).toEqual({ x: 1000 - 32 - 1100, y: 600 - 100 - 32 - 550 });
        // Left of and above the viewport
        expect(revealDataflowBox(box, { x: -500, y: -300, k: 1 }, 1000, 600)).toEqual({ x: -68, y: -68 });
        // Larger than the viewport, its top left corner shows
        expect(revealDataflowBox({ x: 0, y: 0, width: 2000, height: 2000 }, { x: -50, y: 0, k: 1 }, 1000, 600)).toEqual({ x: 32, y: 32 });
    });
});
