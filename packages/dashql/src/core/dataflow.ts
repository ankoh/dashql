import * as glue from '@akohn/dashql-wasm/dashql_dataflow.js';
import * as perfMarks from './perf_marks.js';
import { loadWasmNextToGlue } from './wasm_file.js';

/// The wasm-bindgen module of the layout of the dataflow canvas (`packages/dashql-dataflow/bindings`)
export type DashQLDataflowBindings = Pick<typeof glue, 'DataflowLayout' | 'routeDataflowEdges' | 'denseColumnsForWidth' | 'dataflowConfig' | 'installPanicHook'>;

/// The sizes of the dataflow canvas, in canvas pixels. They are set in the Rust layout (`DataflowLayoutConfig` of
/// `dashql-dataflow`), the module tells them (`DashQLDataflow.config`).
export interface DataflowLayoutConfig {
    boxWidth: number;
    /// The width of a box with a chart, a chart or a table is wider than high
    chartBoxWidth: number;
    /// The width of the box of an input or an attachment
    inputBoxWidth: number;
    /// The height of the header of a box, a collapsed box is its header
    headerHeight: number;
    rowHeight: number;
    /// The space between the header, the rows and the bottom of a box
    rowPadding: number;
    /// The height of the chart below a visualized statement
    chartHeight: number;
    /// The bounds of the width of a resized box and of the height of a resized chart
    minBoxWidth: number;
    maxBoxWidth: number;
    minChartHeight: number;
    maxChartHeight: number;
    /// The least horizontal space between the columns
    layerGap: number;
    /// The least vertical space between the boxes of a column
    boxGap: number;
    /// The space between two parallel edges
    edgeGap: number;
    /// The space between an edge and a box
    edgeBoxGap: number;
    /// The grid that drags and resizes on the canvas snap to, the layout does not snap
    grid: number;
    /// The size of a tile of the dense layout of a narrow canvas
    tileWidth: number;
    tileHeight: number;
}

/// The options of a layout
export interface DataflowLayoutOptions {
    /// Lay out every box as a tile of the size of the config, from top to bottom, for a narrow canvas. The hints are
    /// ignored, the routes run from the bottom of a tile to the top of the next.
    dense?: boolean;
    /// The width of the canvas that the dense layout fits its rows of tiles into
    width?: number;
}

/// A script box of the dataflow canvas
export interface DataflowLayoutBox {
    statements: number;
    /// The statement whose chart follows its row
    chartStatement?: number | null;
    collapsed?: boolean;
    /// The width of the box, the width of the config if absent, the chart box width with a chart
    width?: number | null;
    /// The height of the chart of the box, the chart height of the config if absent
    chartHeight?: number | null;
    /// Is the box an input or an attachment? Its consumers are grouped as if it were absent, it is `inputBoxWidth` wide.
    input?: boolean;
    /// Where the box was, e.g. saved in its `@flow` tag. With hints the boxes keep their columns, their order in a
    /// column and their y.
    hint?: { x: number; y: number } | null;
    /// Was the box just dropped at its hint by the user? The other hints place the layout.
    dropped?: boolean;
}

/// An edge between statements of two boxes
export interface DataflowLayoutEdge {
    fromBox: number;
    fromStatement: number;
    toBox: number;
    toStatement: number;
}

/// A point of the dataflow canvas
export type DataflowPoint = [number, number];

/// An edge to route around the boxes of the dataflow canvas: from a point on the right border of a box to a point on
/// the left border of a box
export interface DataflowRouteEdge {
    from: DataflowPoint;
    to: DataflowPoint;
}

/// The route of an edge between boxes that the layout arranged: a polyline of horizontal and vertical segments from
/// the right border of the source box to the left border of the target box, at the rows of the statements
export interface DataflowLayoutRoute {
    fromBox: number;
    fromStatement: number;
    toBox: number;
    toStatement: number;
    points: DataflowPoint[];
}

/// The geometry of a box
export interface DataflowBoxGeometry {
    x: number;
    y: number;
    width: number;
    height: number;
    /// The top of every statement row, relative to the box. The rows of a collapsed box are its header.
    rows: number[];
}

/// The options of the layout module
export interface DashQLDataflowOptions {
    /// The wasm binary
    wasmBinary?: Uint8Array | ArrayBuffer;
    /// A precompiled wasm module, takes precedence over the binary
    module?: WebAssembly.Module;
}

let instantiated: Promise<void> | null = null;

/// The layout of the dataflow canvas: ELK places the boxes and routes the edges, and orthogonal routes go around boxes
/// at any position. A wasm module of its own, so that the core module does not carry ELK: create it when the canvas
/// opens. A wasm-bindgen module is instantiated once per JS module, the instances share it.
export class DashQLDataflow {
    bindings: DashQLDataflowBindings;
    /// The sizes of the canvas
    readonly config: Readonly<DataflowLayoutConfig>;

    public constructor(bindings: DashQLDataflowBindings) {
        this.bindings = bindings;
        bindings.installPanicHook();
        const c = bindings.dataflowConfig();
        try {
            this.config = Object.freeze({
                boxWidth: c.boxWidth,
                chartBoxWidth: c.chartBoxWidth,
                inputBoxWidth: c.inputBoxWidth,
                headerHeight: c.headerHeight,
                rowHeight: c.rowHeight,
                rowPadding: c.rowPadding,
                chartHeight: c.chartHeight,
                minBoxWidth: c.minBoxWidth,
                maxBoxWidth: c.maxBoxWidth,
                minChartHeight: c.minChartHeight,
                maxChartHeight: c.maxChartHeight,
                layerGap: c.layerGap,
                boxGap: c.boxGap,
                edgeGap: c.edgeGap,
                edgeBoxGap: c.edgeBoxGap,
                grid: c.grid,
                tileWidth: c.tileWidth,
                tileHeight: c.tileHeight,
            });
        } finally {
            c.free();
        }
    }

    /// Create a layout instance, the module is instantiated by the first one
    public static async create(options?: DashQLDataflowOptions): Promise<DashQLDataflow> {
        instantiated ??= (async () => {
            const moduleOrPath = options?.module ?? options?.wasmBinary ?? await loadWasmNextToGlue(glue.wasmUrl);
            await glue.default({ module_or_path: moduleOrPath });
        })();
        try {
            await instantiated;
        } catch (e) {
            instantiated = null;
            throw e;
        }
        // A plain copy of the module namespace, the namespace itself is frozen
        return new DashQLDataflow({ ...glue });
    }

    /// Lay out the boxes of the dataflow canvas, see docs/design/dataflow.md: from scratch without hints, from where
    /// the boxes were with hints
    public computeDataflowLayout(boxes: DataflowLayoutBox[], edges: DataflowLayoutEdge[], options?: DataflowLayoutOptions): DataflowBoxGeometry[] {
        return this.computeDataflowLayoutWithRoutes(boxes, edges, options).boxes;
    }

    /// Lay out the boxes of the dataflow canvas like `computeDataflowLayout`, with the routes of the edges between
    /// boxes
    public computeDataflowLayoutWithRoutes(
        boxes: DataflowLayoutBox[],
        edges: DataflowLayoutEdge[],
        options?: DataflowLayoutOptions,
    ): { boxes: DataflowBoxGeometry[]; routes: DataflowLayoutRoute[] } {
        return perfMarks.measure('dataflow:layout', () => this.layOut(boxes, edges, options ?? {}), () => `${boxes.length} boxes, ${edges.length} edges`);
    }

    /// See `computeDataflowLayoutWithRoutes`
    private layOut(boxes: DataflowLayoutBox[], edges: DataflowLayoutEdge[], options: DataflowLayoutOptions): { boxes: DataflowBoxGeometry[]; routes: DataflowLayoutRoute[] } {
        const layout = new this.bindings.DataflowLayout();
        try {
            if (options.dense) layout.setDense(options.width ?? 0);
            for (const box of boxes) {
                layout.addBox(
                    box.statements,
                    box.chartStatement ?? -1,
                    box.collapsed ?? false,
                    box.width ?? 0,
                    box.chartHeight ?? 0,
                    box.input ?? false,
                    box.hint != null,
                    box.hint?.x ?? 0,
                    box.hint?.y ?? 0,
                    box.dropped ?? false,
                );
            }
            for (const edge of edges) {
                layout.addEdge(edge.fromBox, edge.fromStatement, edge.toBox, edge.toStatement);
            }
            const flat = layout.compute();
            const geometry = boxes.map((_, i) => ({
                x: flat[i * 4],
                y: flat[i * 4 + 1],
                width: flat[i * 4 + 2],
                height: flat[i * 4 + 3],
                rows: Array.from(layout.rows(i)),
            }));
            const flatRoutes = layout.routes();
            const routes: DataflowLayoutRoute[] = [];
            for (let at = 0; at < flatRoutes.length; ) {
                const [fromBox, fromStatement, toBox, toStatement, count] = flatRoutes.slice(at, at + 5);
                at += 5;
                const points: DataflowPoint[] = [];
                for (let p = 0; p < count; ++p, at += 2) points.push([flatRoutes[at], flatRoutes[at + 1]]);
                routes.push({ fromBox, fromStatement, toBox, toStatement, points });
            }
            return { boxes: geometry, routes };
        } finally {
            layout.free();
        }
    }

    /// The tiles that fit side by side into a width of the canvas in the dense layout, at least one. The dense layout of
    /// a width depends only on them.
    public denseColumnsForWidth(width: number): number {
        return this.bindings.denseColumnsForWidth(width);
    }

    /// Route edges of the dataflow canvas around its boxes as polylines of horizontal and vertical segments. An edge
    /// leaves the right border of its source box and enters the left border of its target box; null for an edge
    /// without a way around the boxes.
    public routeDataflowEdges(boxes: { x: number; y: number; width: number; height: number }[], edges: DataflowRouteEdge[]): (DataflowPoint[] | null)[] {
        const flatBoxes = new Float64Array(boxes.length * 4);
        boxes.forEach((b, i) => flatBoxes.set([b.x, b.y, b.width, b.height], i * 4));
        const flatEdges = new Float64Array(edges.length * 4);
        edges.forEach((e, i) => flatEdges.set([e.from[0], e.from[1], e.to[0], e.to[1]], i * 4));
        const flat = this.bindings.routeDataflowEdges(flatBoxes, flatEdges);
        const routes: (DataflowPoint[] | null)[] = [];
        let at = 0;
        for (let i = 0; i < edges.length; ++i) {
            const count = flat[at++];
            const points: DataflowPoint[] = [];
            for (let p = 0; p < count; ++p, at += 2) points.push([flat[at], flat[at + 1]]);
            routes.push(points.length > 0 ? points : null);
        }
        return routes;
    }
}
