import { buildEdgePathBetweenRectangles, PathBuilder, selectHorizontalEdgeType, selectVerticalEdgeType } from '@akohn/dashql-react/dom/graph_edges';
import type { GraphPortSide } from '@akohn/dashql-react/components/graph_port';

export interface AgentGraphBox {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface AgentGraphPort {
    x: number;
    y: number;
    side: GraphPortSide;
}

/// A model of the agent with the edge to Wobble
export interface AgentGraphModelBox extends AgentGraphBox {
    port: AgentGraphPort;
    edge: string;
}

/// How far a card shows its details below its line
export interface AgentGraphDetails {
    /// From 0, closed, to 1, open. It is in between while the card opens or closes.
    open: number;
    /// The height of the details of the open card
    height: number;
}

/// A model to lay out
export interface AgentGraphModel {
    rows: number;
    details?: AgentGraphDetails;
}

/// A tool to lay out
export interface AgentGraphTool {
    details?: AgentGraphDetails;
}

/// A tool of the agent, its card grows to the expanded width while it opens
export interface AgentGraphToolBox extends AgentGraphBox {
    port: AgentGraphPort;
    expandedWidth: number;
}

export interface AgentGraphLayout {
    width: number;
    height: number;
    wobble: AgentGraphBox;
    models: AgentGraphModelBox[];
    tools: AgentGraphToolBox[];
    /// The edges from Wobble to all tools in one path, so that the segments they share draw once
    toolEdges: string;
}

/// The header of a model, and a row of it with the gap to the next one (agent_graph.module.css)
const HEADER_HEIGHT = 40;
const ROW_HEIGHT = 32;
const ROW_GAP = 6;
const ROWS_PADDING = 8;

const PADDING_X = 16;
const PADDING_Y = 32;
const CARD_WIDTH = 256;
const CARD_GAP = 12;
/// A tool is a single line with its command, the longest one is `dashql script format`
const TOOL_WIDTH = 200;
const TOOL_HEIGHT = 32;
const TOOL_GAP = 8;
/// The box of Wobble, its face is smaller: the edges end at the box with some space to the face
const WOBBLE_SIZE = 76;
/// The gap between Wobble and the cards on both sides
const MIN_SIDE_GAP = 48;
const MAX_SIDE_GAP = 144;
/// The widths next to the side gaps with an open card, and the narrowest page with the models left of Wobble and the
/// tools right of it, a narrower one stacks them
const SIDE_BY_SIDE_CONTENT = CARD_WIDTH + WOBBLE_SIZE + CARD_WIDTH;
const SIDE_BY_SIDE_WIDTH = SIDE_BY_SIDE_CONTENT + 2 * (PADDING_X + MIN_SIDE_GAP);

/// The stacked graph: the models in a row above Wobble, the tools in two columns below, their edges in the gap between
const STACKED_MAX_WIDTH = 520;
const STACKED_COLUMN_GAP = 24;
const STACKED_ROW_GAP = 40;

const CORNER = 8;

function modelHeight(rows: number): number {
    return rows === 0 ? HEADER_HEIGHT : HEADER_HEIGHT + rows * ROW_HEIGHT + (rows - 1) * ROW_GAP + ROWS_PADDING;
}

type SelectEdgeType = typeof selectHorizontalEdgeType;

function edgeBetween(selectType: SelectEdgeType, from: AgentGraphBox, to: AgentGraphBox): string {
    const fromX = from.x + from.width / 2;
    const fromY = from.y + from.height / 2;
    const toX = to.x + to.width / 2;
    const toY = to.y + to.height / 2;
    return buildEdgePathBetweenRectangles(
        new PathBuilder(), selectType(fromX, fromY, toX, toY),
        fromX, fromY, toX, toY, from.width, from.height, to.width, to.height, CORNER,
    ).render();
}

/// Boxes of one width below each other, centered at a height
function stack(x: number, centerY: number, width: number, heights: readonly number[], gap: number): AgentGraphBox[] {
    let y = centerY - stackHeight(heights, gap) / 2;
    return heights.map(height => {
        const box = { x, y, width, height };
        y += height + gap;
        return box;
    });
}

function stackHeight(heights: readonly number[], gap: number): number {
    return heights.reduce((sum, height) => sum + height, 0) + Math.max(0, heights.length - 1) * gap;
}

function detailsHeight(details: AgentGraphDetails | undefined): number {
    return details == null ? 0 : details.open * details.height;
}

/// Lay out the graph of the agent in a page: the models left of Wobble, the tools right of it. A narrow page stacks the same boxes. The graph fills the page and is higher where the
/// boxes need it. The other boxes make room for the details of an open card.
export function layoutAgentGraph(
    page: { width: number; height: number }, models: readonly AgentGraphModel[], tools: readonly AgentGraphTool[],
): AgentGraphLayout {
    const width = Math.floor(page.width);
    const modelHeights = models.map(model => modelHeight(model.rows) + detailsHeight(model.details));
    const layout = width >= SIDE_BY_SIDE_WIDTH ? layoutSideBySide : layoutStacked;
    return layout(width, Math.floor(page.height), modelHeights, tools);
}

function toolHeight(tool: AgentGraphTool): number {
    return TOOL_HEIGHT + detailsHeight(tool.details);
}

function layoutSideBySide(width: number, pageHeight: number, modelHeights: number[], tools: readonly AgentGraphTool[]): AgentGraphLayout {
    // The boxes around the center of the graph at 0, the graph is as high as the box that reaches the furthest from it
    const gap = Math.min(MAX_SIDE_GAP, (width - 2 * PADDING_X - SIDE_BY_SIDE_CONTENT) / 2);
    const left = (width - SIDE_BY_SIDE_CONTENT - 2 * gap) / 2;
    const wobbleLeft = left + CARD_WIDTH + gap;
    const toolsLeft = wobbleLeft + WOBBLE_SIZE + gap;
    const wobbleBox = { x: wobbleLeft, y: -WOBBLE_SIZE / 2, width: WOBBLE_SIZE, height: WOBBLE_SIZE };
    const modelStack = stack(left, 0, CARD_WIDTH, modelHeights, CARD_GAP);
    const toolStack = stack(toolsLeft, 0, TOOL_WIDTH, tools.map(toolHeight), TOOL_GAP);
    const reach = Math.max(...[wobbleBox, ...modelStack, ...toolStack].map(box => Math.max(-box.y, box.y + box.height)));
    const height = Math.max(pageHeight, 2 * (PADDING_Y + reach));

    const placed = <T extends AgentGraphBox>(box: T): T => ({ ...box, y: box.y + height / 2 });
    const wobble = placed(wobbleBox);
    const leftPort = (box: AgentGraphBox): AgentGraphPort => ({ x: box.x, y: box.y + box.height / 2, side: 'left' });
    const rightPort = (box: AgentGraphBox): AgentGraphPort => ({ x: box.x + box.width, y: box.y + box.height / 2, side: 'right' });
    return {
        width,
        height,
        wobble,
        models: modelStack.map(placed).map(box => ({
            ...box, port: rightPort(box), edge: edgeBetween(selectHorizontalEdgeType, box, wobble),
        })),
        tools: toolStack.map(placed).map((box, i) => ({
            ...box,
            width: TOOL_WIDTH + (tools[i].details?.open ?? 0) * (CARD_WIDTH - TOOL_WIDTH),
            expandedWidth: CARD_WIDTH,
            port: leftPort(box),
        })),
        toolEdges: toolStack.map(box => edgeBetween(selectHorizontalEdgeType, wobble, placed(box))).join(' '),
    };
}

function layoutStacked(width: number, pageHeight: number, modelHeights: number[], toolsToPlace: readonly AgentGraphTool[]): AgentGraphLayout {
    const contentWidth = Math.min(STACKED_MAX_WIDTH, width - 2 * PADDING_X);
    const left = (width - contentWidth) / 2;
    const center = width / 2;

    // The models end at one height, their edges leave below them
    const modelWidth = (contentWidth - (modelHeights.length - 1) * CARD_GAP) / modelHeights.length;
    const modelsBottom = PADDING_Y + Math.max(0, ...modelHeights);
    const models = modelHeights.map((height, i) => ({
        x: left + i * (modelWidth + CARD_GAP), y: modelsBottom - height, width: modelWidth, height,
    }));
    const wobble = { x: center - WOBBLE_SIZE / 2, y: modelsBottom + STACKED_ROW_GAP, width: WOBBLE_SIZE, height: WOBBLE_SIZE };

    // The tools read row by row, a trunk below Wobble branches to both columns
    const toolWidth = (contentWidth - STACKED_COLUMN_GAP) / 2;
    const toolsTop = wobble.y + WOBBLE_SIZE + STACKED_ROW_GAP;
    const toolHeights = toolsToPlace.map(toolHeight);
    let rowTop = toolsTop;
    const tools: AgentGraphToolBox[] = [];
    for (let i = 0; i < toolHeights.length; i += 2) {
        const row = toolHeights.slice(i, i + 2);
        const rowHeight = Math.max(...row);
        const rowCenter = rowTop + rowHeight / 2;
        row.forEach((height, column) => {
            const x = column === 0 ? left : left + toolWidth + STACKED_COLUMN_GAP;
            tools.push({
                x, y: rowCenter - height / 2, width: toolWidth, height, expandedWidth: toolWidth,
                port: column === 0 ? { x: x + toolWidth, y: rowCenter, side: 'right' } : { x, y: rowCenter, side: 'left' },
            });
        });
        rowTop += rowHeight + TOOL_GAP;
    }
    const toolsBottom = rowTop - TOOL_GAP;
    const wobbleBottom = wobble.y + WOBBLE_SIZE;
    return {
        width,
        height: Math.max(pageHeight, toolsBottom + PADDING_Y),
        wobble,
        models: models.map(box => ({
            ...box,
            port: { x: box.x + box.width / 2, y: box.y + box.height, side: 'bottom' },
            edge: edgeBetween(selectVerticalEdgeType, box, wobble),
        })),
        tools,
        toolEdges: tools.map(({ port }) => {
            const turn = port.side === 'right' ? -CORNER : CORNER;
            return `M ${center} ${wobbleBottom} L ${center} ${port.y - CORNER} Q ${center} ${port.y}, ${center + turn} ${port.y} L ${port.x} ${port.y}`;
        }).join(' '),
    };
}
