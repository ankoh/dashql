import * as React from 'react';
import * as core from '@akohn/dashql';
import { select, zoom, zoomIdentity, type ZoomBehavior, type ZoomTransform } from 'd3';

import { ButtonGroup } from '@akohn/dashql-react/components/button_group';
import { Button, ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { PlusIcon, SymbolIcon, ZoomInIcon, ZoomOutIcon } from '@akohn/dashql-react/components/symbol_icon';
import { ConnectionHealth, connectorInfoOf, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import symbols from '@akohn/dashql-svg-symbols';
import { CONNECTION_HEALTH_COLORS, CONNECTION_HEALTH_NAMES } from '../../connections/connection_status.js';
import { CONNECTOR_ICON_STYLE, useConnectorIcon } from '../../connections/connector_icon.js';
import { useConnectionLabeler } from '../connections/connection_labels.js';
import { VisualizationPanel } from '../../results/visualization_panel.js';
import { GraphPort } from '@akohn/dashql-react/components/graph_port';
import * as graphStyles from '@akohn/dashql-react/components/graph.module.css';
import type { ModifyWorkbookScripts, ScriptData, WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { scriptDisplayName } from '@akohn/dashql/platform/workbook/script_types';
import type { ScriptReferenceReport } from '@akohn/dashql/platform/workbook/script_reference_check';
import { ScriptEntryHeader } from '../feed/script_entry_header.js';
import { deriveDataflowGraph, DataflowEdgeKind, statementTypeLabel, type DataflowGraph, type DataflowInput, type DataflowScript } from './dataflow_graph.js';
import { WorkbookInputCard } from '../inputs/workbook_input_card.js';
import { useApplyWorkbookInput } from '../inputs/use_apply_workbook_input.js';
import type { WorkbookInput } from '@akohn/dashql/platform/workbook/workbook_inputs';
import {
    buildDataflowScene,
    dataflowLineage,
    dataflowNeighbors,
    dataflowRouteKey,
    type DataflowNode,
    nodeKeyOfConnection,
    nodeKeyOfInput,
    nodeKeyOfScript,
    type DataflowHint,
    type DataflowLaidOutRoute,
    type DataflowRouting,
    dataflowLayoutInput,
    EDGE_BADGE_HEIGHT,
    fitDataflowScene,
    revealDataflowBox,
    resizeDataflowBox,
    selectedEdges,
    type DataflowBoxPosition,
    type DataflowBoxSize,
    type DataflowSceneBox,
    type DataflowSceneConnection,
    type DataflowSceneEdge,
    type DataflowSceneInput,
    type DataflowSelection,
} from './dataflow_scene.js';
import { createFlowScript, persistFlowPlacement, removeFlowPositions } from './dataflow_source.js';
import { deleteScript as deleteWorkbookScript, useScriptSelection } from '../scripts/script_selection.js';
import { useOptionalRuntime, useWorkbookDerived, useWorkbookScriptMap } from '@akohn/dashql-react/hooks';
import { useQueryModel } from '@akohn/dashql-react/models/query_model';
import { useOutdatedResult, useScriptModel } from '@akohn/dashql-react/models/script_model';
import { OUTDATED_RESULT_CLASS, OutdatedResultStrip } from '../persistence/outdated_result.js';
import { ResultTableOverlay } from '../../results/result_table_overlay.js';
import { DataflowNodeSheet } from './dataflow_node_sheet.js';
import { useDataflowModule } from './dataflow_module.js';
import { QueryStatusPlaceholder } from '@akohn/dashql-react/components/card_placeholder';
import { useObservedSize } from '@akohn/dashql-react/components/size_observer';
import { NARROW_CONTAINER_WIDTH } from '@akohn/dashql-react/dom/media_query';
import { DataflowTile, dataflowScriptSummary, type DataflowTileStatus } from './dataflow_tile.js';
import * as styles from './dataflow.module.css';
import { quoteIdentifier as quoteSqlIdentifier } from '@akohn/dashql/platform/utils/sql_quote';

const FitIcon = SymbolIcon('graph_align');

/// The approximate width of a character of a statement label, labels are truncated to the box
const LABEL_CHAR_WIDTH = 8;
/// The border of the frame of a chart, see `.chart_body`
const CHART_BORDER = 1;
/// The resize handle in the bottom right corner of a box, and the step of a resize with the arrow keys
const RESIZE_HANDLE = 16;
export const RESIZE_KEY_STEP = 16;
/// Below this scale the text of a box would be too small to read, the boxes are drawn as tiles
export const TILE_SCALE = 0.6;
/// The least scale that fits the dense layout, its text stays legible and a wide layout pans
const DENSE_MIN_SCALE = 0.75;
/// The space around the dense layout when it is fitted
const DENSE_PADDING = 16;

export interface DataflowCanvasDependencies {
    useQueryModel: typeof useQueryModel;
    useScriptModel: typeof useScriptModel;
    VisualizationPanel: typeof VisualizationPanel;
    useDataflowModule: typeof useDataflowModule;
    ScriptEntryHeader: typeof ScriptEntryHeader;
    useWorkbookScriptMap: typeof useWorkbookScriptMap;
    useWorkbookDerived: typeof useWorkbookDerived;
}

const DEFAULT_DEPENDENCIES: DataflowCanvasDependencies = {
    useQueryModel,
    useScriptModel,
    VisualizationPanel,
    useDataflowModule,
    ScriptEntryHeader,
    useWorkbookScriptMap,
    useWorkbookDerived,
};

const NO_REFERENCES: ReadonlyMap<number, ScriptReferenceReport> = new Map();
const NO_INPUTS: WorkbookInput[] = [];
const EMPTY_GRAPH: DataflowGraph = { scripts: [], inputs: [], connections: [], edges: [] };

interface Props {
    workbookScripts: WorkbookScripts;
    modifyWorkbookScripts: ModifyWorkbookScripts;
    /// The connections that the scripts run on, the headers of the boxes show and pick them
    scriptConnections: ReadonlyMap<string, ConnectionState>;
    /// Open the script in the editor dialog
    onInspect?: (scriptKey: number) => void;
    /// A script to show, e.g. one that the prompt created: the canvas moves its box into view, once
    revealRequest?: DataflowRevealRequest | null;
    /// The height that the prompt covers at the bottom of the canvas, a revealed box stays above it
    bottomInset?: () => number;
    dependencies?: DataflowCanvasDependencies;
}

/// A script that the canvas shows, a new request shows it again
export interface DataflowRevealRequest {
    scriptKey: number;
}

interface Position {
    x: number;
    y: number;
}

/// The size of a box during a resize: its width and the height of its chart, null without a chart
interface ResizedBox {
    width: number;
    chartHeight: number | null;
}

/// Snap a size to the grid, within its bounds
function snapSize(value: number, min: number, max: number, grid: number): number {
    return Math.min(max, Math.max(min, Math.round(value / grid) * grid));
}

function truncate(text: string, length: number): string {
    return text.length <= length ? text : `${text.slice(0, length - 1)}…`;
}

/// The dataflow of a workbook: every script is a box of its statements, edges show the flow of data between them.
/// The core lays the boxes out with ELK and routes the edges. Every layout starts from where the boxes were, so
/// boxes keep their columns, their order in a column and their y while the scripts are edited. A dropped or resized
/// box makes the others move as little as possible, then every box is saved in the `@flow` tag of its script, so a
/// reload shows the same layout. Arrange lays out every box anew.
export function DataflowCanvas(props: Props): React.ReactElement {
    const dependencies = props.dependencies ?? DEFAULT_DEPENDENCIES;
    // The layout is a wasm module of its own, loaded with the first canvas
    const { layout, error } = dependencies.useDataflowModule();
    if (layout == null) {
        return (
            <div className={styles.viewport} data-testid="dataflow-loading">
                <div className={styles.empty}>{error != null ? `Eclipse Layout Kernel failed to load: ${error.message}` : 'Loading Eclipse Layout Kernel…'}</div>
            </div>
        );
    }
    return <DataflowCanvasView {...props} dependencies={dependencies} layoutModule={layout} />;
}

function DataflowCanvasView(props: Props & { dependencies: DataflowCanvasDependencies; layoutModule: core.DashQLDataflow }): React.ReactElement {
    const { workbookScripts, modifyWorkbookScripts, dependencies, layoutModule } = props;
    // The sizes of the canvas, set by the layout
    const config = layoutModule.config;
    const viewportRef = React.useRef<HTMLDivElement | null>(null);
    // The layer of the scene, an HTML element that the zoom transforms (see `.scene` of dataflow.module.css)
    const sceneRef = React.useRef<HTMLDivElement | null>(null);
    const zoomRef = React.useRef<ZoomBehavior<HTMLDivElement, unknown> | null>(null);
    const transformRef = React.useRef<ZoomTransform>(zoomIdentity);
    const [selection, setSelection] = React.useState<DataflowSelection | null>(null);
    const [hover, setHover] = React.useState<DataflowSelection | null>(null);
    const [drag, setDrag] = React.useState<{ node: DataflowNode; position: Position } | null>(null);
    const [resize, setResize] = React.useState<{ scriptKey: number; size: ResizedBox } | null>(null);
    const [arrangeRevision, setArrangeRevision] = React.useState(0);
    // A canvas as narrow as a phone (NARROW_CONTAINER_WIDTH) shows the dense layout: tiles from top to bottom. The layout waits for
    // the width of the canvas.
    const viewportSize = useObservedSize(viewportRef);
    const dense = viewportSize != null && viewportSize.width < NARROW_CONTAINER_WIDTH;
    // The rows of the dense layout fit the canvas, inside the padding of the fit. The layout depends on the tiles that
    // fit a row, not on every pixel of the width.
    const denseWidth = dense ? viewportSize.width - 2 * DENSE_PADDING : 0;
    const denseColumns = dense ? layoutModule.denseColumnsForWidth(denseWidth) : 0;
    // Is the canvas zoomed out so far that the boxes are drawn as tiles?
    const [zoomedOut, setZoomedOut] = React.useState(false);
    const tiled = dense || zoomedOut;
    // Is the sheet of the selection open (a tap on a tile opens it), and the script whose result shows over the page
    const [sheetOpen, setSheetOpen] = React.useState(false);
    const [resultOf, setResultOf] = React.useState<number | null>(null);

    // Where the layout placed the boxes without `@flow` tags, by script key. The boxes keep these positions while
    // the workbook changes, so that only new boxes are placed. A box that a growing neighbour would overlap is placed
    // again, a tag always wins.
    const placedRef = React.useRef(new Map<number, Position>());
    // Where the layout or a drag placed the inputs, by name, and the connections, by id. No script holds the position
    // of an input or a connection.
    const placedInputsRef = React.useRef(new Map<string, Position>());
    const placedConnectionsRef = React.useRef(new Map<string, Position>());
    // A drop or a resize that waits for its layout: the dropped box and where it was dropped, or the resized script
    // and its size. The layout after it is saved.
    const commitRef = React.useRef<{ node: DataflowNode; position: Position | null; size: ResizedBox | null } | null>(null);
    // Arrange lays out every box anew
    const arrangingRef = React.useRef(false);
    const { apply: applyInput, literalOf, busyInputs } = useApplyWorkbookInput(workbookScripts.workbookId, modifyWorkbookScripts);

    // The scripts and the derived view of the runtime, the graph keeps what did not change
    const scripts = dependencies.useWorkbookScriptMap(workbookScripts.workbookId);
    const derived = dependencies.useWorkbookDerived(workbookScripts.workbookId);
    const graphRef = React.useRef<DataflowGraph | null>(null);
    const graph = React.useMemo(() => deriveDataflowGraph(graphRef.current, derived, scripts), [derived, scripts]);
    graphRef.current = graph;
    const scriptOf = React.useCallback((script: DataflowScript): ScriptData | undefined => scripts[script.scriptKey], [scripts]);
    const chartStatement = React.useCallback((script: DataflowScript) => {
        const statementId = scriptOf(script)?.annotations.visualizeQuery?.statementId;
        return statementId != null && statementId < script.statements.length ? statementId : null;
    }, [scriptOf]);

    // Every box is laid out from where it was: where the last layout put it, else where its `@flow` tag saved it. A
    // dropped box is laid out from where it was dropped, a resized one with its new size. ELK keeps the columns, the
    // order in a column and the y of the boxes, and routes the edges between them.
    const layout = React.useMemo((): { boxes: DataflowBoxPosition[]; laidOut: ReadonlyMap<string, DataflowLaidOutRoute> } => {
        const placed = placedRef.current;
        const placedInputs = placedInputsRef.current;
        const placedConnections = placedConnectionsRef.current;
        const commit = commitRef.current;
        const arranging = arrangingRef.current;
        arrangingRef.current = false;
        const tagOf = (script: DataflowScript): Position | null => {
            if (arranging) return null;
            const flow = scriptOf(script)?.annotations.flowPosition;
            return flow?.x != null && flow.y != null ? { x: flow.x, y: flow.y } : null;
        };
        const sizeOf = (script: DataflowScript): DataflowBoxSize | null => {
            const flow = scriptOf(script)?.annotations.flowPosition;
            if (commit?.size != null && commit.node.scriptKey === script.scriptKey) {
                return { width: commit.size.width, chartHeight: commit.size.chartHeight ?? flow?.height ?? null };
            }
            return flow != null ? { width: flow.width, chartHeight: flow.height } : null;
        };
        const hintOf = (node: DataflowNode, last: Position | undefined, saved: Position | null): DataflowHint | null => {
            if (commit?.position != null && commit.node.scriptKey === node.scriptKey && commit.node.input === node.input
                && commit.node.connection === node.connection) {
                return { ...commit.position, dropped: true };
            }
            const at = last ?? saved;
            return at == null ? null : { x: at.x, y: at.y };
        };
        if (graph.scripts.length === 0 || viewportSize == null) return { boxes: [], laidOut: new Map() };
        const keys = [
            ...graph.scripts.map(script => nodeKeyOfScript(script.scriptKey)),
            ...graph.inputs.map(input => nodeKeyOfInput(input.name)),
            ...graph.connections.map(c => nodeKeyOfConnection(c.connectionId)),
        ];
        const input = dataflowLayoutInput(
            graph,
            script => hintOf({ scriptKey: script.scriptKey }, placed.get(script.scriptKey), tagOf(script)),
            chartStatement,
            input => hintOf({ input: input.name }, placedInputs.get(input.name), null),
            sizeOf,
            c => hintOf({ connection: c.connectionId }, placedConnections.get(c.connectionId), null),
        );
        const result = layoutModule.computeDataflowLayoutWithRoutes(input.boxes, input.edges, { dense, width: denseWidth });
        const boxes = result.boxes;
        const rect = (i: number) => ({ x: boxes[i].x, y: boxes[i].y, width: boxes[i].width, height: boxes[i].height });
        const laidOut = new Map(result.routes.map(r => [
            dataflowRouteKey(keys[r.fromBox], r.fromStatement, keys[r.toBox], r.toStatement),
            { from: rect(r.fromBox), to: rect(r.toBox), points: r.points },
        ]));
        // The dense layout ignores the positions, they stay those of the full boxes
        if (dense) return { boxes, laidOut };
        // Remember where the boxes of analyzed scripts are, a script without statements is placed again once it has some
        placed.clear();
        graph.scripts.forEach((script, i) => {
            if (script.statements.length > 0) placed.set(script.scriptKey, { x: boxes[i].x, y: boxes[i].y });
        });
        placedInputs.clear();
        graph.inputs.forEach((input, i) => {
            const p = boxes[graph.scripts.length + i];
            if (p != null) placedInputs.set(input.name, { x: p.x, y: p.y });
        });
        placedConnections.clear();
        graph.connections.forEach((c, i) => {
            const p = boxes[graph.scripts.length + graph.inputs.length + i];
            if (p != null) placedConnections.set(c.connectionId, { x: p.x, y: p.y });
        });
        return { boxes, laidOut };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- a drop, a resize and arrange lay out again by a new revision, the layout reads them from refs; a dense layout changes with `denseColumns`, not with the width
    }, [graph, scriptOf, chartStatement, arrangeRevision, layoutModule, dense, denseColumns, viewportSize == null]);
    const positions = layout.boxes;

    // After a drop or a resize, every script box is saved in its `@flow` tag: a reload lays out from there and shows
    // the same layout. Tags that already hold the position and the size stay.
    const persistLayout = React.useEffectEvent((positions: DataflowBoxPosition[]) => {
        const commit = commitRef.current;
        if (commit == null) return;
        commitRef.current = null;
        // The dense layout writes no positions
        if (dense) return;
        graph.scripts.forEach((s, i) => {
            const script = scripts[s.scriptKey];
            const p = positions[i];
            if (script == null || p == null || s.statements.length === 0) return;
            const flow = script.annotations.flowPosition;
            const resized = commit.size != null && commit.node.scriptKey === s.scriptKey ? commit.size : null;
            const width = resized != null ? resized.width : flow?.width ?? null;
            const height = resized != null ? resized.chartHeight ?? flow?.height ?? null : flow?.height ?? null;
            persistFlowPlacement(script, { x: p.x, y: p.y }, width, height, modifyWorkbookScripts);
        });
    });
    React.useEffect(() => persistLayout(positions), [positions]);

    // A dragged box follows the pointer, a resized box takes the size of the pointer. The other boxes make room once
    // the size is written.
    const shown = React.useMemo(() => {
        if (drag == null && resize == null) return positions;
        const out = positions.slice();
        if (drag != null) {
            const { node } = drag;
            const inputIndex = graph.inputs.findIndex(i => i.name === node.input);
            const connectionIndex = graph.connections.findIndex(c => c.connectionId === node.connection);
            const index = node.input != null
                ? (inputIndex >= 0 ? graph.scripts.length + inputIndex : -1)
                : node.connection != null
                  ? (connectionIndex >= 0 ? graph.scripts.length + graph.inputs.length + connectionIndex : -1)
                  : graph.scripts.findIndex(s => s.scriptKey === node.scriptKey);
            if (index >= 0 && out[index] != null) out[index] = { ...out[index], x: drag.position.x, y: drag.position.y };
        }
        if (resize != null) {
            const index = graph.scripts.findIndex(s => s.scriptKey === resize.scriptKey);
            if (index >= 0 && out[index] != null) {
                out[index] = resizeDataflowBox(out[index], chartStatement(graph.scripts[index]), resize.size.width, resize.size.chartHeight, config);
            }
        }
        return out;
    }, [positions, drag, resize, graph.scripts, graph.inputs, graph.connections, chartStatement, config]);
    // The edges between boxes go around the other boxes, routed by the core
    // Edges follow the routes of the layout, the edges of a dragged or resized box are routed around the boxes
    const routing: DataflowRouting = React.useMemo(
        () => ({ laidOut: layout.laidOut, route: (boxes, edges) => layoutModule.routeDataflowEdges(boxes, edges) }),
        [layout, layoutModule],
    );
    // No scene until the layout knows the width of the canvas
    const scene = React.useMemo(
        () => buildDataflowScene(shown.length < graph.scripts.length ? EMPTY_GRAPH : graph, shown, chartStatement, config, routing, dense),
        [graph, shown, chartStatement, config, routing, dense],
    );
    // The lineage of the selection: what it reads and what reads it, directly or through others. The rest fades.
    const lineage = React.useMemo(() => dataflowLineage(scene, selection), [scene, selection]);
    const fadedScript = (scriptKey: number) => lineage != null && !lineage.scripts.has(scriptKey);
    const fadedInput = (name: string) => lineage != null && !lineage.inputs.has(name);
    const fadedConnection = (connectionId: string) => lineage != null && !lineage.connections.has(connectionId);
    const fadedEdge = (edge: DataflowSceneEdge) => lineage != null && !lineage.edges.has(edge);
    // The edges of the lineage and of the hovered box, a drag hides the ones of the hovered box
    const dragging = drag != null;
    const highlighted = React.useMemo(() => {
        const edges = new Set(lineage?.edges ?? []);
        if (!dragging) for (const edge of selectedEdges(scene, hover)) edges.add(edge);
        return scene.edges.filter(edge => edges.has(edge));
    }, [scene, lineage, hover, dragging]);
    const highlightedSet = React.useMemo(() => new Set(highlighted), [highlighted]);

    // Zoom and pan, the transform is applied to the DOM directly
    const fit = React.useCallback((animate = false) => {
        const viewport = viewportRef.current;
        const behavior = zoomRef.current;
        if (viewport == null || behavior == null) return;
        const { x, y, scale } = dense
            ? fitDataflowScene(scene.bounds, viewport.clientWidth, viewport.clientHeight, DENSE_PADDING, DENSE_MIN_SCALE)
            // The full boxes fit at most down to the scale of the tiles: the canvas opens with the results in the boxes,
            // zooming out further shows the tiles
            : fitDataflowScene(scene.bounds, viewport.clientWidth, viewport.clientHeight, undefined, TILE_SCALE);
        const target = zoomIdentity.translate(x, y).scale(scale);
        if (animate) select(viewport).transition().duration(160).call(behavior.transform, target);
        else select(viewport).call(behavior.transform, target);
    }, [scene.bounds, dense]);
    React.useLayoutEffect(() => {
        const viewport = viewportRef.current;
        if (viewport == null) return;
        const behavior = zoom<HTMLDivElement, unknown>()
            .scaleExtent([0.1, 2])
            .clickDistance(4)
            // A pinch on a touchpad is a wheel with ctrlKey and zooms the canvas over the rows and charts too. A tile of
            // the dense layout pans the canvas, a tap on it selects it.
            .filter(event => {
                // The canvas zooms and pans on its free space and its boxes, not on the toolbar, the controls or a sheet
                const target = event.target instanceof Node ? event.target : null;
                if (target !== viewport && !(sceneRef.current?.contains(target) ?? false)) return false;
                if (event.type === 'wheel' && event.ctrlKey) return true;
                if (event.ctrlKey || event.button) return false;
                const control = event.target instanceof Element ? event.target.closest('button, [role="button"], foreignObject') : null;
                return control == null || control.hasAttribute('data-dataflow-pan');
            })
            .on('zoom', event => {
                transformRef.current = event.transform;
                const scene = sceneRef.current;
                const { x, y, k } = event.transform;
                if (scene != null) scene.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
                // The text of the tiles keeps its size on the screen
                scene?.style.setProperty('--dataflow_zoom', String(event.transform.k));
                setZoomedOut(event.transform.k < TILE_SCALE);
            });
        zoomRef.current = behavior;
        select(viewport).call(behavior).on('dblclick.zoom', null);
        return () => {
            select(viewport).on('.zoom', null);
            zoomRef.current = null;
        };
    }, []);
    // A pinch never zooms the page while the canvas is open, wherever the pointer is.
    // Chromium sends a pinch as a wheel with ctrlKey, Safari as gesture events.
    React.useEffect(() => {
        const prevent = (event: Event) => {
            if (event.type !== 'wheel' || (event as WheelEvent).ctrlKey) event.preventDefault();
        };
        const options = { capture: true, passive: false };
        document.addEventListener('wheel', prevent, options);
        document.addEventListener('gesturestart', prevent, options);
        document.addEventListener('gesturechange', prevent, options);
        return () => {
            document.removeEventListener('wheel', prevent, options);
            document.removeEventListener('gesturestart', prevent, options);
            document.removeEventListener('gesturechange', prevent, options);
        };
    }, []);
    // Fit once the first boxes are placed, and again when the canvas switches between the dense and the full layout
    const fittedRef = React.useRef(false);
    React.useLayoutEffect(() => {
        fittedRef.current = false;
    }, [dense]);
    React.useLayoutEffect(() => {
        if (fittedRef.current || scene.boxes.length === 0) return;
        fittedRef.current = true;
        fit();
    }, [fit, scene.boxes.length]);
    // A requested script shows once its box is laid out with its statements, at the same zoom. It isn't selected, the
    // outline of a selected box would stay on it.
    const revealedRef = React.useRef<DataflowRevealRequest | null>(null);
    const revealRequest = props.revealRequest ?? null;
    const { bottomInset } = props;
    React.useLayoutEffect(() => {
        if (revealRequest == null || revealRequest === revealedRef.current) return;
        const box = scene.boxes.find(b => b.script.scriptKey === revealRequest.scriptKey);
        const viewport = viewportRef.current;
        const behavior = zoomRef.current;
        if (box == null || box.script.statements.length === 0 || viewport == null || behavior == null) return;
        revealedRef.current = revealRequest;
        const current = transformRef.current;
        const target = revealDataflowBox(box, current, viewport.clientWidth, viewport.clientHeight, bottomInset?.() ?? 0);
        if (target == null) return;
        select(viewport).transition().duration(160).call(behavior.transform, zoomIdentity.translate(target.x, target.y).scale(current.k));
    }, [revealRequest, scene.boxes, bottomInset]);
    const zoomBy = React.useCallback((factor: number) => {
        const viewport = viewportRef.current;
        const behavior = zoomRef.current;
        if (viewport != null && behavior != null) select(viewport).transition().duration(120).call(behavior.scaleBy, factor);
    }, []);

    // Dragging a box by its header, and resizing a box by the handle in its bottom right corner: the width of the box
    // and the height of its chart, a box without a chart only changes its width. Moves and the release are followed on
    // the window, the pointer leaves the box.
    const dragRef = React.useRef<{ node: DataflowNode; pointerId: number; startX: number; startY: number; origin: Position; position: Position | null } | null>(null);
    const resizeRef = React.useRef<{ scriptKey: number; pointerId: number; startX: number; startY: number; origin: ResizedBox; size: ResizedBox } | null>(null);
    // A drop or a resize lays out from the dropped box or with the new size, then every script box is saved. An input
    // keeps the position of the drop while the canvas is open.
    const commitLayout = React.useCallback((commit: NonNullable<typeof commitRef.current>) => {
        commitRef.current = commit;
        setArrangeRevision(r => r + 1);
    }, []);
    const onPointerMove = React.useEffectEvent((event: PointerEvent) => {
        const k = transformRef.current.k;
        const drag = dragRef.current;
        if (drag != null && drag.pointerId === event.pointerId) {
            const dx = (event.clientX - drag.startX) / k;
            const dy = (event.clientY - drag.startY) / k;
            // A drag starts after a move of 4px on the screen
            if (drag.position != null || Math.hypot(dx * k, dy * k) >= 4) {
                const grid = config.grid;
                drag.position = { x: Math.round((drag.origin.x + dx) / grid) * grid, y: Math.round((drag.origin.y + dy) / grid) * grid };
                setDrag({ node: drag.node, position: drag.position });
            }
        }
        const resize = resizeRef.current;
        if (resize != null && resize.pointerId === event.pointerId) {
            const width = snapSize(resize.origin.width + (event.clientX - resize.startX) / k, config.minBoxWidth, config.maxBoxWidth, config.grid);
            const chartHeight = resize.origin.chartHeight == null
                ? null
                : snapSize(resize.origin.chartHeight + (event.clientY - resize.startY) / k, config.minChartHeight, config.maxChartHeight, config.grid);
            if (width !== resize.size.width || chartHeight !== resize.size.chartHeight) {
                resize.size = { width, chartHeight };
                setResize({ scriptKey: resize.scriptKey, size: resize.size });
            }
        }
    });
    const onPointerEnd = React.useEffectEvent((event: PointerEvent, commit: boolean) => {
        const drag = dragRef.current;
        if (drag != null && drag.pointerId === event.pointerId) {
            dragRef.current = null;
            setDrag(null);
            // A release without a move selects the box, a tap on a tile also opens the sheet of the selection
            if (commit && drag.position == null) {
                setSelection({ node: drag.node, statementId: null });
                if (tiled) setSheetOpen(true);
            } else if (commit) {
                commitLayout({ node: drag.node, position: drag.position, size: null });
            }
        }
        const resize = resizeRef.current;
        if (resize != null && resize.pointerId === event.pointerId) {
            resizeRef.current = null;
            setResize(null);
            const { size, origin } = resize;
            if (commit && (size.width !== origin.width || size.chartHeight !== origin.chartHeight)) {
                commitLayout({ node: { scriptKey: resize.scriptKey }, position: null, size });
            }
        }
    });
    React.useEffect(() => {
        const move = (event: PointerEvent) => onPointerMove(event);
        const up = (event: PointerEvent) => onPointerEnd(event, true);
        const cancel = (event: PointerEvent) => onPointerEnd(event, false);
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', cancel);
        return () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', cancel);
        };
    }, []);
    const startDrag = React.useCallback((event: React.PointerEvent, node: DataflowNode, origin: Position) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        dragRef.current = { node, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origin: { x: origin.x, y: origin.y }, position: null };
    }, []);
    const onResizeDown = React.useCallback((event: React.PointerEvent, box: DataflowSceneBox) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const origin = { width: box.width, chartHeight: box.chart?.height ?? null };
        resizeRef.current = { scriptKey: box.script.scriptKey, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origin, size: origin };
    }, []);
    const onResizeKey = React.useCallback((event: React.KeyboardEvent, box: DataflowSceneBox) => {
        let width = box.width;
        let chartHeight = box.chart?.height ?? null;
        if (event.key === 'ArrowLeft') width -= RESIZE_KEY_STEP;
        else if (event.key === 'ArrowRight') width += RESIZE_KEY_STEP;
        else if (event.key === 'ArrowUp' && chartHeight != null) chartHeight -= RESIZE_KEY_STEP;
        else if (event.key === 'ArrowDown' && chartHeight != null) chartHeight += RESIZE_KEY_STEP;
        else return;
        event.preventDefault();
        event.stopPropagation();
        const size = {
            width: snapSize(width, config.minBoxWidth, config.maxBoxWidth, config.grid),
            chartHeight: chartHeight == null ? null : snapSize(chartHeight, config.minChartHeight, config.maxChartHeight, config.grid),
        };
        // A box at a bound of its size stays as it is
        if (size.width === box.width && size.chartHeight === (box.chart?.height ?? null)) return;
        commitLayout({ node: { scriptKey: box.script.scriptKey }, position: null, size });
    }, [commitLayout, config]);

    // Creating and removing scripts
    // The selected script of the workbook, not the selection of the boxes
    const scriptSelection = useScriptSelection();
    const deleteScript = React.useCallback(
        (script: ScriptData) => { deleteWorkbookScript(scriptSelection, workbookScripts, modifyWorkbookScripts, script.fileName); },
        [scriptSelection, workbookScripts, modifyWorkbookScripts],
    );
    // The headers of the boxes show the diagnostics of the script references like the feed
    const scriptReferences = derived?.references ?? NO_REFERENCES;
    // The core of the runtime, or the one that the package instantiated, e.g. of a canvas without a runtime
    const coreInstance = useOptionalRuntime()?.core ?? core.DashQL.instantiated();
    const quoteIdentifier = React.useCallback((name: string) => coreInstance?.quoteIdentifier(name) ?? quoteSqlIdentifier(name), [coreInstance]);
    const createAt = React.useCallback((position: Position | null, producer: ScriptData | null) => {
        const outcome = createFlowScript(position, producer, quoteIdentifier, modifyWorkbookScripts);
        // The created script is selected, the outcome names it by its key
        if (outcome.ok && typeof outcome.id === 'number') scriptSelection.select(workbookScripts.workbookId, outcome.id);
    }, [quoteIdentifier, modifyWorkbookScripts, workbookScripts, scriptSelection]);
    // The layout places a script that reads a box right of it, in a free slot
    const createDownstream = React.useCallback((box: DataflowSceneBox) => {
        createAt(null, scripts[box.script.scriptKey] ?? null);
    }, [scripts, createAt]);
    const createNew = React.useCallback(() => createAt(null, null), [createAt]);
    // A click on the free canvas: the viewport, the scene has no size of its own
    const onFreeCanvas = React.useCallback((event: React.SyntheticEvent) => event.target === viewportRef.current, []);
    const onCanvasDoubleClick = React.useCallback((event: React.MouseEvent<HTMLDivElement>) => {
        if (!onFreeCanvas(event)) return;
        // The dense layout writes no positions, the full layout places the new script
        if (dense) {
            createAt(null, null);
            return;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        const [x, y] = transformRef.current.invert([event.clientX - rect.left, event.clientY - rect.top]);
        const grid = config.grid;
        createAt({ x: Math.round(x / grid) * grid, y: Math.round(y / grid) * grid }, null);
    }, [createAt, config, onFreeCanvas, dense]);
    const arrange = React.useCallback(() => {
        placedRef.current.clear();
        placedInputsRef.current.clear();
        placedConnectionsRef.current.clear();
        // The tags are removed with the next analysis, the next layout ignores them already
        arrangingRef.current = true;
        const scripts = graph.scripts.map(scriptOf).filter((s): s is ScriptData => s != null);
        removeFlowPositions(scripts, modifyWorkbookScripts);
        setArrangeRevision(r => r + 1);
        fittedRef.current = false;
    }, [graph.scripts, scriptOf, modifyWorkbookScripts]);

    const onKeyDown = React.useCallback((event: React.KeyboardEvent) => {
        if (event.target !== viewportRef.current) return;
        if (event.key === 'Escape') setSelection(null);
        else if (event.key === '+' || event.key === '=') zoomBy(1.25);
        else if (event.key === '-') zoomBy(0.8);
        else if (event.key === 'f') fit(true);
        else return;
        event.preventDefault();
        event.stopPropagation();
    }, [fit, zoomBy]);

    const internal = scene.edges.filter(e => e.internal);
    const between = scene.edges.filter(e => !e.internal);
    const solid = (e: DataflowSceneEdge) => e.kind === DataflowEdgeKind.Inline || e.kind === DataflowEdgeKind.Table
        || e.kind === DataflowEdgeKind.Input || e.kind === DataflowEdgeKind.Connection;
    const renderHighlight = (edge: DataflowSceneEdge) => (
        <path
            key={edge.key}
            className={solid(edge) || edge.internal ? graphStyles.edgeHighlight : graphStyles.crossEdgeHighlight}
            d={edge.path}
            style={solid(edge) || edge.internal ? { strokeWidth: 2 } : undefined}
            data-dataflow-edge-highlight={edge.key}
        />
    );
    const renderBadge = (edge: DataflowSceneEdge) => edge.badge == null ? null : (
        <g
            key={edge.key}
            className={graphStyles.edgeBadge}
            transform={`translate(${edge.badge.x}, ${edge.badge.y})`}
            data-highlighted={highlightedSet.has(edge) || undefined}
            data-faded={fadedEdge(edge) || undefined}
            data-dataflow-badge={edge.key}
        >
            <rect
                className={styles.badge}
                x={-edge.badge.width / 2}
                y={-EDGE_BADGE_HEIGHT / 2}
                width={edge.badge.width}
                height={EDGE_BADGE_HEIGHT}
                rx={EDGE_BADGE_HEIGHT / 2}
            />
            <text className={styles.badge_text}>{edge.badge.text}</text>
        </g>
    );
    // The inputs as the feed and the dashboard show them, with their warnings
    const workbookInputs = derived?.inputs ?? NO_INPUTS;
    // The connections by their views, with their labels and health
    const labelOf = useConnectionLabeler();
    const connectionOf = (connectionId: string) => props.scriptConnections.get(connectionId) ?? null;
    const connectionName = (connectionId: string) => {
        const connection = connectionOf(connectionId);
        return connection != null ? labelOf(connection).text : connectionId;
    };
    // A tap on a tile selects it and opens the sheet of the selection, on a narrow canvas and on a zoomed out one. The
    // sheet is modal, the selection changes only from within it while it is open.
    const selectTile = (node: DataflowNode) => {
        setSelection({ node, statementId: null });
        setSheetOpen(true);
    };
    const sheetNode = selection?.node ?? null;
    return (
        <div
            ref={viewportRef}
            className={styles.viewport}
            role="region"
            aria-label={`Dataflow of ${scene.boxes.length} scripts`}
            tabIndex={0}
            onKeyDown={onKeyDown}
            onClick={event => { if (onFreeCanvas(event)) setSelection(null); }}
            onDoubleClick={onCanvasDoubleClick}
            data-testid="dataflow-canvas"
            data-electron-drag-region="false"
        >
            <div ref={sceneRef} className={styles.scene} data-dataflow-scene>
                <svg className={styles.svg}>
                    {/* The outlines of the boxes, below every edge */}
                    <g>
                        {!tiled && scene.boxes.map(box => (
                            <rect
                                key={box.script.scriptKey}
                                className={styles.card}
                                data-dataflow-card={box.script.scriptKey}
                                data-faded={fadedScript(box.script.scriptKey) || undefined}
                                // A selected box outlines the whole card, not its header
                                data-selected={selection?.node.scriptKey === box.script.scriptKey && selection.statementId == null}
                                x={box.x}
                                y={box.y}
                                width={box.width}
                                height={box.height}
                                rx={8}
                                ry={8}
                            />
                        ))}
                        {!tiled && scene.inputs.map(box => (
                            <rect
                                key={`input:${box.input.name}`}
                                className={styles.card}
                                data-faded={fadedInput(box.input.name) || undefined}
                                data-selected={selection?.node.input === box.input.name}
                                x={box.x}
                                y={box.y}
                                width={box.width}
                                height={box.height}
                                rx={8}
                                ry={8}
                            />
                        ))}
                        {!tiled && scene.connections.map(box => (
                            <rect
                                key={nodeKeyOfConnection(box.connection.connectionId)}
                                className={styles.card}
                                data-faded={fadedConnection(box.connection.connectionId) || undefined}
                                data-selected={selection?.node.connection === box.connection.connectionId}
                                x={box.x}
                                y={box.y}
                                width={box.width}
                                height={box.height}
                                rx={8}
                                ry={8}
                            />
                        ))}
                    </g>
                    {/* The edges between boxes run on the outlines up to their ports, the layout routes them around the boxes */}
                    <g aria-hidden="true">
                        {between.filter(solid).map(edge => (
                            <path key={edge.key} className={graphStyles.edge} d={edge.path} style={{ strokeWidth: 2 }} data-dataflow-edge={edge.key} data-kind={edge.kind} data-faded={fadedEdge(edge) || undefined} />
                        ))}
                    </g>
                    <g aria-hidden="true">
                        {between.filter(e => !solid(e)).map(edge => (
                            <path key={edge.key} className={graphStyles.crossEdge} d={edge.path} data-dataflow-edge={edge.key} data-kind={edge.kind} data-faded={fadedEdge(edge) || undefined} />
                        ))}
                    </g>
                    {!tiled && (
                        <g className={graphStyles.edgeBadgeLayer}>
                            {between.filter(e => !highlightedSet.has(e)).map(renderBadge)}
                        </g>
                    )}
                    {/* The edges between the rows of a box run inside its padding */}
                    {!tiled && (
                        <g aria-hidden="true">
                            {internal.map(edge => (
                                <path key={edge.key} className={graphStyles.edge} d={edge.path} style={{ strokeWidth: 2 }} data-dataflow-edge={edge.key} data-kind={edge.kind} data-faded={fadedEdge(edge) || undefined} />
                            ))}
                        </g>
                    )}
                    {tiled && (
                        <g data-dataflow-tiles={dense ? 'dense' : 'zoomed-out'}>
                            {scene.boxes.map(box => (
                                <DataflowScriptTile
                                    key={box.script.scriptKey}
                                    box={box}
                                    script={scripts[box.script.scriptKey]}
                                    dense={dense}
                                    selected={selection?.node.scriptKey === box.script.scriptKey}
                                    faded={fadedScript(box.script.scriptKey)}
                                    useQueryModel={dependencies.useQueryModel}
                                    onSelect={() => selectTile({ scriptKey: box.script.scriptKey })}
                                    onInspect={props.onInspect != null ? () => props.onInspect?.(box.script.scriptKey) : undefined}
                                    onPointerDown={dense ? undefined : event => startDrag(event, { scriptKey: box.script.scriptKey }, box)}
                                    onHover={hovered => setHover(hovered ? { node: { scriptKey: box.script.scriptKey }, statementId: null } : null)}
                                />
                            ))}
                            {scene.inputs.map(box => {
                                const input = workbookInputs.find(i => i.name === box.input.name) ?? null;
                                return (
                                    <DataflowTile
                                        key={box.input.name}
                                        x={box.x}
                                        y={box.y}
                                        width={box.width}
                                        height={box.height}
                                        name={`:${box.input.name}`}
                                        status={busyInputs.has(box.input.name) ? 'running' : 'idle'}
                                        summary={input?.value ?? box.input.type.sql}
                                        dense={dense}
                                        selected={selection?.node.input === box.input.name}
                                        faded={fadedInput(box.input.name)}
                                        aria-label={`Input :${box.input.name}, ${box.input.type.sql}`}
                                        data-testid="dataflow-input-tile"
                                        data-dataflow-tile={nodeKeyOfInput(box.input.name)}
                                        onSelect={() => selectTile({ input: box.input.name })}
                                        onPointerDown={dense ? undefined : event => startDrag(event, { input: box.input.name }, box)}
                                        onHover={hovered => setHover(hovered ? { node: { input: box.input.name }, statementId: null } : null)}
                                    />
                                );
                            })}
                            {scene.connections.map(box => {
                                const connectionId = box.connection.connectionId;
                                const health = connectionOf(connectionId)?.connectionHealth ?? ConnectionHealth.NOT_STARTED;
                                const name = connectionName(connectionId);
                                return (
                                    <DataflowTile
                                        key={connectionId}
                                        x={box.x}
                                        y={box.y}
                                        width={box.width}
                                        height={box.height}
                                        name={name}
                                        status={connectionTileStatus(health)}
                                        summary={CONNECTION_HEALTH_NAMES[health]}
                                        dense={dense}
                                        selected={selection?.node.connection === connectionId}
                                        faded={fadedConnection(connectionId)}
                                        aria-label={`Connection ${name}, ${CONNECTION_HEALTH_NAMES[health]}`}
                                        data-testid="dataflow-connection-tile"
                                        data-dataflow-tile={nodeKeyOfConnection(connectionId)}
                                        onSelect={() => selectTile({ connection: connectionId })}
                                        onPointerDown={dense ? undefined : event => startDrag(event, { connection: connectionId }, box)}
                                        onHover={hovered => setHover(hovered ? { node: { connection: connectionId }, statementId: null } : null)}
                                    />
                                );
                            })}
                        </g>
                    )}
                    <g>
                        {!tiled && scene.boxes.map(box => (
                            <DataflowBox
                                config={config}
                                key={box.script.scriptKey}
                                box={box}
                                workbookScripts={workbookScripts}
                                modifyWorkbookScripts={modifyWorkbookScripts}
                                scriptConnections={props.scriptConnections}
                                scriptReferences={scriptReferences.get(box.script.scriptKey) ?? null}
                                script={scripts[box.script.scriptKey]}
                                selection={selection?.node.scriptKey === box.script.scriptKey ? selection : null}
                                faded={fadedScript(box.script.scriptKey)}
                                dragging={drag?.node.scriptKey === box.script.scriptKey}
                                resizing={resize?.scriptKey === box.script.scriptKey}
                                dependencies={dependencies}
                                onHandleDown={startDrag}
                                onResizeDown={onResizeDown}
                                onResizeKey={onResizeKey}
                                onSelect={setSelection}
                                onHover={setHover}
                                onInspect={props.onInspect}
                                onDelete={deleteScript}
                                onCreateDownstream={createDownstream}
                            />
                        ))}
                        {!tiled && scene.inputs.map(box => (
                            <DataflowInputBox
                                config={config}
                                key={box.input.name}
                                box={box}
                                input={workbookInputs.find(i => i.name === box.input.name) ?? null}
                                selected={selection?.node.input === box.input.name}
                                faded={fadedInput(box.input.name)}
                                dragging={drag?.node.input === box.input.name}
                                busy={busyInputs.has(box.input.name)}
                                onHandleDown={startDrag}
                                onSelect={setSelection}
                                onHover={setHover}
                                literalOf={literalOf}
                                onCommit={applyInput}
                            />
                        ))}
                        {!tiled && scene.connections.map(box => (
                            <DataflowConnectionBox
                                config={config}
                                key={box.connection.connectionId}
                                box={box}
                                connection={connectionOf(box.connection.connectionId)}
                                name={connectionName(box.connection.connectionId)}
                                selected={selection?.node.connection === box.connection.connectionId}
                                faded={fadedConnection(box.connection.connectionId)}
                                dragging={drag?.node.connection === box.connection.connectionId}
                                onHandleDown={startDrag}
                                onSelect={setSelection}
                                onHover={setHover}
                            />
                        ))}
                    </g>
                    {/* The highlighted edges and their badges are drawn on top of the boxes */}
                    <g className={graphStyles.edgeHighlightLayer} aria-hidden="true" data-dataflow-highlight-layer>
                        {highlighted.filter(e => !tiled || !e.internal).map(renderHighlight)}
                        {!tiled && highlighted.filter(e => !e.internal).map(renderBadge)}
                    </g>
                    {/* The ports are drawn on top of the highlighted edges that end in them, a tile has none */}
                    {!tiled && <g aria-hidden="true" data-dataflow-port-layer>
                        {scene.boxes.map(box => <DataflowBoxPorts key={box.script.scriptKey} box={box} highlighted={highlighted} config={config} />)}
                        {scene.inputs.map(box => (
                            <DataflowInputPorts
                                key={box.input.name}
                                box={box}
                                config={config}
                                highlighted={highlighted.length > 0 && highlighted.some(e => e.input === box.input.name)}
                            />
                        ))}
                        {scene.connections.map(box => (
                            <DataflowInputPorts
                                key={box.connection.connectionId}
                                box={box}
                                config={config}
                                highlighted={highlighted.length > 0 && highlighted.some(e => e.connection === box.connection.connectionId)}
                            />
                        ))}
                    </g>}
                </svg>
            </div>
            {scene.boxes.length === 0 && (
                <div className={styles.empty}>The scripts of the workbook appear here, double-click to add one.</div>
            )}
            <div className={styles.toolbar}>
                <Button size={ButtonSize.Small} variant={ButtonVariant.Default} leadingVisual={PlusIcon} onClick={createNew} data-testid="dataflow-new-script">New script</Button>
                {/* The dense layout ignores the positions, Arrange would only remove those of the full layout */}
                {!dense && <Button size={ButtonSize.Small} variant={ButtonVariant.Default} onClick={arrange} data-testid="dataflow-arrange">Arrange</Button>}
            </div>
            <ButtonGroup className={styles.controls} aria-label="Dataflow zoom controls">
                <IconButton variant={ButtonVariant.Default} size={ButtonSize.Small} aria-label="Zoom in" onClick={() => zoomBy(1.25)}><ZoomInIcon size={12} /></IconButton>
                <IconButton variant={ButtonVariant.Default} size={ButtonSize.Small} aria-label="Zoom out" onClick={() => zoomBy(0.8)}><ZoomOutIcon size={12} /></IconButton>
                <IconButton variant={ButtonVariant.Default} size={ButtonSize.Small} aria-label="Fit dataflow" onClick={() => fit(true)}><FitIcon size={12} /></IconButton>
            </ButtonGroup>
            {tiled && sheetOpen && sheetNode != null && (
                <DataflowSheet
                    node={sheetNode}
                    scene={scene}
                    workbookId={workbookScripts.workbookId}
                    scripts={scripts}
                    input={sheetNode.input != null ? workbookInputs.find(i => i.name === sheetNode.input) ?? null : null}
                    busy={sheetNode.input != null && busyInputs.has(sheetNode.input)}
                    connection={sheetNode.connection != null ? connectionOf(sheetNode.connection) : null}
                    connectionName={connectionName}
                    literalOf={literalOf}
                    onCommitInput={applyInput}
                    dependencies={dependencies}
                    onSelect={node => setSelection({ node, statementId: null })}
                    onEdit={props.onInspect != null ? scriptKey => { setSheetOpen(false); props.onInspect?.(scriptKey); } : undefined}
                    onResult={scriptKey => { setSheetOpen(false); setResultOf(scriptKey); }}
                    onClose={() => setSheetOpen(false)}
                />
            )}
            {resultOf != null && (
                <DataflowResult
                    script={scripts[resultOf]}
                    useQueryModel={dependencies.useQueryModel}
                    onClose={() => setResultOf(null)}
                />
            )}
        </div>
    );
}

/// The sheet of a tapped tile: the script or the input with its models, its neighbors on the canvas
function DataflowSheet(props: {
    node: DataflowNode;
    scene: ReturnType<typeof buildDataflowScene>;
    workbookId: string;
    scripts: Record<number, ScriptData>;
    input: WorkbookInput | null;
    busy: boolean;
    literalOf: (input: WorkbookInput, value: string) => { literal: string } | { error: string };
    onCommitInput: (name: string, literal: string) => void;
    /// The view of the connection of the sheet, null for other nodes
    connection: ConnectionState | null;
    connectionName: (connectionId: string) => string;
    dependencies: DataflowCanvasDependencies;
    onSelect: (neighbor: DataflowNode) => void;
    onEdit?: (scriptKey: number) => void;
    onResult: (scriptKey: number) => void;
    onClose: () => void;
}): React.ReactElement {
    const { node, scene, scripts } = props;
    const model = props.dependencies.useScriptModel(props.workbookId, node.scriptKey ?? null);
    const script = node.scriptKey != null ? scripts[node.scriptKey] : undefined;
    const query = props.dependencies.useQueryModel(script?.latestQueryId ?? null);
    const { reads, readBy } = React.useMemo(() => dataflowNeighbors(scene, node), [scene, node]);
    const nameOf = (neighbor: DataflowNode) => {
        if (neighbor.input != null) return `:${neighbor.input}`;
        if (neighbor.connection != null) return props.connectionName(neighbor.connection);
        const fileName = scripts[neighbor.scriptKey]?.fileName;
        return fileName != null ? scriptDisplayName(fileName) : String(neighbor.scriptKey);
    };
    if (node.connection != null) {
        const health = props.connection?.connectionHealth ?? ConnectionHealth.NOT_STARTED;
        return (
            <DataflowNodeSheet
                title={nameOf(node)}
                status={connectionTileStatus(health)}
                statusText={CONNECTION_HEALTH_NAMES[health]}
                summary={`${readBy.length} ${readBy.length === 1 ? 'script reads' : 'scripts read'} its tables`}
                reads={reads}
                readBy={readBy}
                nameOf={nameOf}
                onSelect={props.onSelect}
                onClose={props.onClose}
            />
        );
    }
    if (node.input != null) {
        return (
            <DataflowNodeSheet
                title={`:${node.input}`}
                status={props.busy ? 'running' : 'idle'}
                summary={props.input?.type.sql ?? ''}
                value={props.input != null && (
                    <WorkbookInputCard input={props.input} variant="block" busy={props.busy} literalOf={props.literalOf} onCommit={props.onCommitInput} />
                )}
                reads={reads}
                readBy={readBy}
                nameOf={nameOf}
                onSelect={props.onSelect}
                onClose={props.onClose}
            />
        );
    }
    const scriptKey = node.scriptKey;
    const { status, summary } = dataflowScriptSummary(query, script);
    const { onEdit, onResult } = props;
    return (
        <DataflowNodeSheet
            title={nameOf(node)}
            status={status}
            summary={summary}
            reads={reads}
            readBy={readBy}
            nameOf={nameOf}
            onSelect={props.onSelect}
            onEdit={onEdit != null ? () => onEdit(scriptKey) : undefined}
            onRun={model != null ? () => void model.run() : undefined}
            running={model?.runActive === true || status === 'running'}
            outdated={model?.outdated ?? null}
            onResult={query?.result != null ? () => onResult(scriptKey) : undefined}
            onClose={props.onClose}
        />
    );
}

/// The result of a script in a card over the page, opened from its sheet
function DataflowResult(props: { script: ScriptData | undefined; useQueryModel: DataflowCanvasDependencies['useQueryModel']; onClose: () => void }): React.ReactElement | null {
    const model = props.useQueryModel(props.script?.latestQueryId ?? null);
    if (props.script == null || model == null) return null;
    return <ResultTableOverlay scriptName={scriptDisplayName(props.script.fileName)} model={model} onClose={props.onClose} />;
}

interface BoxProps {
    box: DataflowSceneBox;
    config: core.DataflowLayoutConfig;
    workbookScripts: WorkbookScripts;
    modifyWorkbookScripts: ModifyWorkbookScripts;
    scriptConnections: ReadonlyMap<string, ConnectionState>;
    scriptReferences: ScriptReferenceReport | null;
    script: ScriptData | undefined;
    selection: DataflowSelection | null;
    /// Is the box outside of the lineage of the selection?
    faded: boolean;
    dragging: boolean;
    resizing: boolean;
    dependencies: DataflowCanvasDependencies;
    /// Start a drag of a node from where it is
    onHandleDown: (event: React.PointerEvent, node: DataflowNode, origin: Position) => void;
    onResizeDown: (event: React.PointerEvent, box: DataflowSceneBox) => void;
    onResizeKey: (event: React.KeyboardEvent, box: DataflowSceneBox) => void;
    onSelect: (selection: DataflowSelection) => void;
    /// The pointer enters a box with its selection or leaves it with null
    onHover: (selection: DataflowSelection | null) => void;
    onInspect?: (scriptKey: number) => void;
    onDelete: (script: ScriptData) => void;
    onCreateDownstream: (box: DataflowSceneBox) => void;
}

/// The ports of a script box, on its statement rows
function DataflowBoxPorts(props: { box: DataflowSceneBox; highlighted: DataflowSceneEdge[]; config: core.DataflowLayoutConfig }): React.ReactElement {
    const { box } = props;
    const config = props.config;
    const scriptKey = box.script.scriptKey;
    const touches = (statementId: number, side: 'from' | 'to') => props.highlighted.some(edge => {
        const port = edge[side];
        return port.scriptKey === scriptKey && port.statementId === statementId;
    });
    return (
        <g data-dataflow-ports={scriptKey}>
            {box.rows.map(row => {
                const id = row.statement.statementId;
                const y = row.y + config.rowHeight / 2;
                return (
                    <React.Fragment key={id}>
                        {row.input && <GraphPort x={box.x + config.rowPadding} y={y} side="left" highlighted={touches(id, 'to')} data-dataflow-port="input" />}
                        {row.output && <GraphPort x={box.x + box.width - config.rowPadding} y={y} side="right" highlighted={touches(id, 'from')} data-dataflow-port="output" />}
                    </React.Fragment>
                );
            })}
        </g>
    );
}

/// The output port of an input or a connection box, on its row
function DataflowInputPorts(props: { box: DataflowSceneInput | DataflowSceneConnection; highlighted: boolean; config: core.DataflowLayoutConfig }): React.ReactElement | null {
    const { box } = props;
    const config = props.config;
    if (!box.output) return null;
    const y = box.rowY + config.rowHeight / 2;
    const x = box.x + box.width - config.rowPadding;
    return <GraphPort x={x} y={y} side="right" highlighted={props.highlighted} data-dataflow-port="output" />;
}

/// The controls in the header of a box, a pointer down on them does not drag the box
const HEADER_CONTROLS = 'button, input, textarea, select, a, [role="button"], [role="menuitem"], [contenteditable]';

/// Is a pointer event on the header itself, not on one of its controls or in a popover that the header portals?
function onHeaderItself(event: React.SyntheticEvent): boolean {
    const target = event.target as Element;
    return event.currentTarget.contains(target) && target.closest(HEADER_CONTROLS) == null;
}

/// A script box: the header of the feed entry of the script, the statement rows, and the chart. The ports are drawn
/// by `DataflowBoxPorts` in a layer of their own.
function DataflowBox(props: BoxProps): React.ReactElement {
    const { box, script } = props;
    const config = props.config;
    const model = props.dependencies.useQueryModel(script?.latestQueryId ?? null);
    const query = model?.query ?? null;
    const outdated = useOutdatedResult(props.workbookScripts.workbookId, script ?? null, false);
    const name = scriptDisplayName(box.script.fileName);
    const scriptKey = box.script.scriptKey;
    const terminal = box.rows.length - 1;
    const result = model?.result ?? null;
    // A new script reads the whole script, so the add button sits at the vertical middle of the box
    const addY = box.y + box.height / 2;
    const labelChars = (badgeWidth: number) => Math.max(4, Math.floor((box.width - 2 * config.rowPadding - 16 - badgeWidth - 8) / LABEL_CHAR_WIDTH));
    // The box has no editor, the edit button of the header opens the script in the editor dialog
    const onInspect = props.onInspect;
    const edit = React.useCallback(() => onInspect?.(scriptKey), [onInspect, scriptKey]);
    return (
        <g
            className={styles.box}
            data-dataflow-box={scriptKey}
            data-selected={props.selection != null && props.selection.statementId == null}
            data-faded={props.faded || undefined}
            data-dragging={props.dragging || undefined}
            data-resizing={props.resizing || undefined}
            onPointerEnter={() => props.onHover({ node: { scriptKey }, statementId: null })}
            onPointerLeave={() => props.onHover(null)}
        >
            <rect className={styles.hover_hit} x={box.x} y={box.y} width={box.width} height={box.height} rx={8} ry={8} />
            <g
                className={styles.header}
                data-dataflow-handle
                role="button"
                tabIndex={0}
                aria-label={`${name}, ${box.rows.length} statements`}
                onPointerDown={event => props.onHandleDown(event, { scriptKey }, box)}
                onDoubleClick={event => { event.stopPropagation(); props.onInspect?.(scriptKey); }}
                onKeyDown={event => {
                    if (event.key === 'Enter') props.onInspect?.(scriptKey);
                    else if (event.key === ' ') props.onSelect({ node: { scriptKey }, statementId: null });
                    else return;
                    event.preventDefault();
                }}
            >
                <rect x={box.x} y={box.y} width={box.width} height={config.headerHeight} rx={8} ry={8} className={styles.header_hit} />
            </g>
            {/* The header of the feed entry, a drag on its free space moves the box */}
            <foreignObject
                x={box.x}
                y={box.y}
                width={box.width}
                height={config.headerHeight}
                className={styles.header_object}
            >
                <div
                    className={styles.header_body}
                    data-dataflow-header={scriptKey}
                    onPointerDown={event => { if (onHeaderItself(event)) props.onHandleDown(event, { scriptKey }, box); }}
                    onDoubleClick={event => {
                        if (!onHeaderItself(event)) return;
                        event.stopPropagation();
                        props.onInspect?.(scriptKey);
                    }}
                >
                    <props.dependencies.ScriptEntryHeader
                        workbookScripts={props.workbookScripts}
                        modifyWorkbookScripts={props.modifyWorkbookScripts}
                        scriptKey={scriptKey}
                        scriptConnections={props.scriptConnections}
                        scriptReferences={props.scriptReferences}
                        onDelete={props.onDelete}
                        onEdit={onInspect != null ? edit : undefined}
                        // The snippets show in the editor dialog, the box has no room for them
                        snippets={false}
                        className={styles.entry_header}
                    />
                </div>
            </foreignObject>
            {box.rows.map(row => {
                const id = row.statement.statementId;
                const selected = props.selection?.statementId === id;
                const badge = statementTypeLabel(row.statement.statementType);
                const badgeWidth = badge.length * 6 + 10;
                return (
                    <g
                        key={id}
                        className={styles.statement}
                        data-dataflow-statement={`${scriptKey}.${id}`}
                        data-selected={selected}
                        role="button"
                        tabIndex={0}
                        aria-label={`${badge} ${row.statement.label}`}
                        onClick={event => { event.stopPropagation(); props.onSelect({ node: { scriptKey }, statementId: id }); }}
                        onDoubleClick={event => { event.stopPropagation(); props.onInspect?.(scriptKey); }}
                        onKeyDown={event => {
                            if (event.key !== 'Enter' && event.key !== ' ') return;
                            event.preventDefault();
                            props.onSelect({ node: { scriptKey }, statementId: id });
                        }}
                    >
                        <rect className={graphStyles.node_frame} x={box.x + config.rowPadding} y={row.y} width={box.width - 2 * config.rowPadding} height={config.rowHeight} rx={6} ry={6} />
                        <g className={styles.type_badge} transform={`translate(${box.x + config.rowPadding + 8}, ${row.y + config.rowHeight / 2})`}>
                            <rect x={0} y={-EDGE_BADGE_HEIGHT / 2} width={badgeWidth} height={EDGE_BADGE_HEIGHT} rx={EDGE_BADGE_HEIGHT / 2} />
                            <text x={badgeWidth / 2}>{badge}</text>
                        </g>
                        <text className={styles.label} x={box.x + config.rowPadding + 16 + badgeWidth} y={row.y + config.rowHeight / 2}>
                            {truncate(row.statement.label, labelChars(badgeWidth))}
                        </text>
                    </g>
                );
            })}
            {box.chart != null && script?.annotations.visualizeQuery != null && (
                <foreignObject x={box.chart.x} y={box.chart.y} width={box.chart.width} height={box.chart.height} className={styles.chart}>
                    <div className={styles.chart_body} data-outdated={outdated != null || undefined}>
                        {/* A result that no longer fits the script fades, the row along its bottom tells why */}
                        {outdated != null && query?.resultTable != null && <OutdatedResultStrip outdated={outdated} className={styles.chart_outdated_strip} />}
                        {query?.resultTable != null
                            ? <div className={outdated != null ? `${styles.chart_result} ${OUTDATED_RESULT_CLASS}` : styles.chart_result}>
                                <props.dependencies.VisualizationPanel
                                    model={model}
                                    visualizeQuery={script.annotations.visualizeQuery}
                                    width={box.chart.width - 2 * CHART_BORDER}
                                    height={box.chart.height - 2 * CHART_BORDER}
                                    preview
                                />
                            </div>
                            : <QueryStatusPlaceholder query={query ?? null} />}
                    </div>
                </foreignObject>
            )}
            {box.chart == null && result != null && terminal >= 0 && (
                <text className={styles.summary} x={box.x + box.width - config.rowPadding - 10} y={box.rows[terminal].y + config.rowHeight / 2}>
                    {`${result.numRows} × ${result.numCols}`}
                </text>
            )}
            <g
                className={styles.add}
                role="button"
                tabIndex={0}
                aria-label={`Add a script that reads ${name}`}
                data-dataflow-action="add"
                transform={`translate(${box.x + box.width + 14}, ${addY})`}
                onPointerDown={event => event.stopPropagation()}
                onClick={event => { event.stopPropagation(); props.onCreateDownstream(box); }}
                onKeyDown={event => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    props.onCreateDownstream(box);
                }}
            >
                <circle r={8} />
                <path d="M -4 0 L 4 0 M 0 -4 L 0 4" />
            </g>
            <g
                className={styles.resize_handle}
                role="button"
                tabIndex={0}
                aria-label={box.chart != null
                    ? `Resize ${name}. Current width ${box.width}, chart height ${box.chart.height}`
                    : `Resize ${name}. Current width ${box.width}`}
                data-dataflow-resize={scriptKey}
                data-chart={box.chart != null || undefined}
                transform={`translate(${box.x + box.width - RESIZE_HANDLE}, ${box.y + box.height - RESIZE_HANDLE})`}
                onPointerDown={event => props.onResizeDown(event, box)}
                onClick={event => event.stopPropagation()}
                onKeyDown={event => props.onResizeKey(event, box)}
            >
                <rect width={RESIZE_HANDLE} height={RESIZE_HANDLE} className={styles.resize_hit} />
                <path d="M 12 6 V 12 H 6 Z" />
            </g>
        </g>
    );
}

/// The tile of a script box: its status and a line about its result, from the latest query of the script
function DataflowScriptTile(props: {
    box: DataflowSceneBox;
    script: ScriptData | undefined;
    dense: boolean;
    selected: boolean;
    faded: boolean;
    useQueryModel: DataflowCanvasDependencies['useQueryModel'];
    onSelect: () => void;
    onInspect?: () => void;
    onPointerDown?: (event: React.PointerEvent) => void;
    onHover: (hovered: boolean) => void;
}): React.ReactElement {
    const { box, script } = props;
    const model = props.useQueryModel(script?.latestQueryId ?? null);
    const { status, text, summary } = dataflowScriptSummary(model, script);
    const name = scriptDisplayName(box.script.fileName);
    return (
        <DataflowTile
            x={box.x}
            y={box.y}
            width={box.width}
            height={box.height}
            name={name}
            status={status}
            summary={summary}
            dense={props.dense}
            selected={props.selected}
            faded={props.faded}
            aria-label={`${name}, ${status}, ${text}`}
            data-testid="dataflow-tile"
            data-dataflow-tile={nodeKeyOfScript(box.script.scriptKey)}
            onSelect={props.onSelect}
            onInspect={props.onInspect}
            onPointerDown={props.onPointerDown}
            onHover={props.onHover}
        />
    );
}

interface InputBoxProps {
    box: DataflowSceneInput;
    config: core.DataflowLayoutConfig;
    /// The input of the workbook, null while the inputs follow the graph
    input: WorkbookInput | null;
    selected: boolean;
    faded: boolean;
    dragging: boolean;
    busy: boolean;
    onHandleDown: (event: React.PointerEvent, node: DataflowNode, origin: Position) => void;
    onSelect: (selection: DataflowSelection) => void;
    /// The pointer enters a box with its selection or leaves it with null
    onHover: (selection: DataflowSelection | null) => void;
    literalOf: (input: WorkbookInput, value: string) => { literal: string } | { error: string };
    onCommit: (name: string, literal: string) => void;
}

/// The box of an input: the header with the name and the type, and the value in its row. Enter in the value writes it
/// and runs the scripts that use the input.
function DataflowInputBox(props: InputBoxProps): React.ReactElement {
    const { box } = props;
    const config = props.config;
    const input: DataflowInput = box.input;
    const name = input.name;
    const select = () => props.onSelect({ node: { input: name }, statementId: null });
    return (
        <g
            className={styles.box}
            data-dataflow-input={name}
            data-selected={props.selected}
            data-faded={props.faded || undefined}
            data-dragging={props.dragging || undefined}
            onPointerEnter={() => props.onHover({ node: { input: name }, statementId: null })}
            onPointerLeave={() => props.onHover(null)}
        >
            <rect className={styles.hover_hit} x={box.x} y={box.y} width={box.width} height={box.height} rx={8} ry={8} />
            <g
                className={styles.header}
                data-dataflow-handle
                role="button"
                tabIndex={0}
                aria-label={`Input :${name}, ${input.type.sql}`}
                onPointerDown={event => props.onHandleDown(event, { input: name }, box)}
                onKeyDown={event => {
                    if (event.key !== ' ' && event.key !== 'Enter') return;
                    event.preventDefault();
                    select();
                }}
            >
                <rect x={box.x} y={box.y} width={box.width} height={config.headerHeight} rx={8} ry={8} className={styles.header_hit} />
                <text className={styles.title} x={box.x + 12} y={box.y + config.headerHeight / 2}>{truncate(`:${name}`, 16)}</text>
                <text className={styles.input_type} x={box.x + box.width - 12} y={box.y + config.headerHeight / 2} data-inferred={!input.type.cast || undefined}>
                    {truncate(input.type.sql, 14)}
                </text>
            </g>
            {props.input != null && (
                <foreignObject x={box.x + config.rowPadding} y={box.rowY} width={box.width - 2 * config.rowPadding} height={config.rowHeight} className={styles.input_row}>
                    <WorkbookInputCard input={props.input} variant="block" busy={props.busy} literalOf={props.literalOf} onCommit={props.onCommit} />
                </foreignObject>
            )}
        </g>
    );
}

/// The status of the tile of a connection by its health
function connectionTileStatus(health: ConnectionHealth): DataflowTileStatus {
    switch (health) {
        case ConnectionHealth.ONLINE: return 'succeeded';
        case ConnectionHealth.CONNECTING: return 'running';
        case ConnectionHealth.FAILED: return 'failed';
        default: return 'idle';
    }
}

interface ConnectionBoxProps {
    box: DataflowSceneConnection;
    config: core.DataflowLayoutConfig;
    /// The view of the connection, null while the connections follow the graph
    connection: ConnectionState | null;
    /// The label of the connection
    name: string;
    selected: boolean;
    faded: boolean;
    dragging: boolean;
    onHandleDown: (event: React.PointerEvent, node: DataflowNode, origin: Position) => void;
    onSelect: (selection: DataflowSelection) => void;
    /// The pointer enters a box with its selection or leaves it with null
    onHover: (selection: DataflowSelection | null) => void;
}

/// The box of a connection: the header with the connector and the name, and the health in its row. Its edges run to
/// the statements that read the tables of its database (docs/design/dataflow.md).
function DataflowConnectionBox(props: ConnectionBoxProps): React.ReactElement {
    const { box, config, connection } = props;
    const connectorIcon = useConnectorIcon();
    const connectionId = box.connection.connectionId;
    const health = connection?.connectionHealth ?? ConnectionHealth.NOT_STARTED;
    const node: DataflowNode = { connection: connectionId };
    const select = () => props.onSelect({ node, statementId: null });
    const rowMiddle = box.rowY + config.rowHeight / 2;
    return (
        <g
            className={styles.box}
            data-dataflow-connection={connectionId}
            data-selected={props.selected}
            data-faded={props.faded || undefined}
            data-dragging={props.dragging || undefined}
            onPointerEnter={() => props.onHover({ node, statementId: null })}
            onPointerLeave={() => props.onHover(null)}
        >
            <rect className={styles.hover_hit} x={box.x} y={box.y} width={box.width} height={box.height} rx={8} ry={8} />
            <g
                className={styles.header}
                data-dataflow-handle
                role="button"
                tabIndex={0}
                aria-label={`Connection ${props.name}, ${CONNECTION_HEALTH_NAMES[health]}`}
                onPointerDown={event => props.onHandleDown(event, node, box)}
                onKeyDown={event => {
                    if (event.key !== ' ' && event.key !== 'Enter') return;
                    event.preventDefault();
                    select();
                }}
            >
                <rect x={box.x} y={box.y} width={box.width} height={config.headerHeight} rx={8} ry={8} className={styles.header_hit} />
                {connection != null && (
                    <use
                        href={`${symbols}#${connectorIcon(connectorInfoOf(connection))}`}
                        x={box.x + 12}
                        y={box.y + config.headerHeight / 2 - 7}
                        width={14}
                        height={14}
                        style={CONNECTOR_ICON_STYLE}
                    />
                )}
                <text className={styles.connection_title} x={box.x + 32} y={box.y + config.headerHeight / 2}>{truncate(props.name, 22)}</text>
            </g>
            {/* The health in a card of its own like the rows of a script, the port of the edges is on its right border */}
            <rect className={graphStyles.node_frame} x={box.x + config.rowPadding} y={box.rowY} width={box.width - 2 * config.rowPadding} height={config.rowHeight} rx={6} ry={6} />
            <circle cx={box.x + config.rowPadding + 14} cy={rowMiddle} r={4} style={{ fill: CONNECTION_HEALTH_COLORS[health] }} />
            <text className={styles.connection_health} x={box.x + config.rowPadding + 26} y={rowMiddle} data-dataflow-connection-health>
                {CONNECTION_HEALTH_NAMES[health]}
            </text>
        </g>
    );
}

