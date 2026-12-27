import { describe, expect, it } from 'vitest';

import { layoutAgentGraph, type AgentGraphBox, type AgentGraphLayout, type AgentGraphModel, type AgentGraphTool } from './agent_graph_layout.js';

const MODELS: AgentGraphModel[] = [{ rows: 3 }, { rows: 0 }];
/// As many tools as the commands of dashql
const TOOLS: AgentGraphTool[] = Array.from({ length: 12 }, () => ({}));

const boxesOf = (layout: AgentGraphLayout): AgentGraphBox[] => [layout.wobble, ...layout.models, ...layout.tools];
const overlap = (a: AgentGraphBox, b: AgentGraphBox) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe('the layout of the graph of the agent', () => {
    it('places Wobble between the models and the tools', () => {
        const layout = layoutAgentGraph({ width: 1200, height: 900 }, MODELS, TOOLS);
        expect([layout.width, layout.height]).toEqual([1200, 900]);
        const { wobble } = layout;
        expect(wobble.y + wobble.height / 2).toBe(450);
        for (const model of layout.models) expect(model.x + model.width).toBeLessThan(wobble.x);
        for (const tool of layout.tools) expect(tool.x).toBeGreaterThan(wobble.x + wobble.width);
    });

    it('grows higher than a low page', () => {
        expect(layoutAgentGraph({ width: 1200, height: 300 }, MODELS, TOOLS).height).toBeGreaterThan(300);
    });

    it('stacks the models, Wobble and the tools on a narrow page', () => {
        const { models, wobble, tools } = layoutAgentGraph({ width: 390, height: 700 }, MODELS, TOOLS);
        for (const model of models) expect(model.y + model.height).toBeLessThan(wobble.y);
        for (const tool of tools) expect(tool.y).toBeGreaterThan(wobble.y + wobble.height);
    });

    it.each([320, 390, 600, 715, 716, 1200, 2000])('keeps the boxes apart and inside a page of %ipx', width => {
        const layout = layoutAgentGraph({ width, height: 700 }, MODELS, TOOLS);
        const boxes = boxesOf(layout);
        boxes.forEach((box, i) => {
            expect(box.x).toBeGreaterThanOrEqual(0);
            expect(box.x + box.width).toBeLessThanOrEqual(width);
            expect(box.y + box.height).toBeLessThanOrEqual(layout.height);
            for (const other of boxes.slice(i + 1)) expect(overlap(box, other)).toBe(false);
        });
        // Every edge has a path, without a number that is none
        for (const path of [...layout.models.map(model => model.edge), layout.toolEdges]) expect(path).toMatch(/^M [\d ,.MLQ-]+$/);
    });

    it.each([390, 715, 716, 1200].flatMap(width => [0.4, 1].flatMap(open => [
        { width, open, model: 1, tool: null }, ...[0, 3, 8, 9, 11].map(tool => ({ width, open, model: null, tool })),
    ])))('makes room for an open card: %o', ({ width, open, model, tool }) => {
        const page = { width, height: 700 };
        const details = { open, height: 60 };
        const closed = layoutAgentGraph(page, MODELS, TOOLS);
        const layout = layoutAgentGraph(
            page,
            MODELS.map((m, i) => i === model ? { ...m, details } : m),
            TOOLS.map((t, i) => i === tool ? { ...t, details } : t),
        );
        const heightOf = (l: AgentGraphLayout) => (tool == null ? l.models[model!] : l.tools[tool]).height;
        expect(heightOf(layout)).toBeCloseTo(heightOf(closed) + open * 60);
        const boxes = boxesOf(layout);
        boxes.forEach((box, i) => {
            expect(box.x + box.width).toBeLessThanOrEqual(width);
            expect(box.y).toBeGreaterThanOrEqual(0);
            expect(box.y + box.height).toBeLessThanOrEqual(layout.height);
            for (const other of boxes.slice(i + 1)) expect(overlap(box, other)).toBe(false);
        });
        for (const { port, y, height } of layout.tools) expect(port.y).toBeCloseTo(y + height / 2);
    });
});
