import type { View } from 'vega';
import type { TopLevelSpec } from 'vega-lite';
import { afterEach, describe, expect, it } from 'vitest';

import { createChartConfig, LIGHT_CHART_COLORS, withChartLook, withCrosshair, withViewEncodings } from '@akohn/dashql/platform/workbook/chart_config';

import { loadVega } from './vegalite_loader.js';
import { injectVegaLiteCrossFilter, injectVegaStableScaleDomains, VegaCrossFilterUpdater, type VegaStableScaleDomain } from './vegalite_crossfilter.js';
import { createEmbedOptions, patchChartSpec } from './vegalite_theme.js';

const CHANNELS = ['Search', 'Direct', 'Social', 'Email'];
const ROWS = Array.from({ length: 6 }, (_, week) => CHANNELS.map((channel, i) => ({
    week: new Date(Date.UTC(2026, 5, 1 + 7 * week)).toISOString(),
    channel,
    sessions: 1000 * (i + 1) + 50 * week,
}))).flat().map((row, i) => ({ _rownum: i, ...row }));

/// The positions of the entries of the legends of a view in the coordinates of the view
function legendEntries(view: View): { x: number; y: number }[] {
    const entries: { x: number; y: number }[] = [];
    const visit = (node: unknown, x: number, y: number, inEntries: boolean) => {
        const scene = node as { role?: string; items?: unknown[]; x?: number; y?: number; marktype?: string };
        const entriesHere = inEntries || scene.role === 'legend-entry';
        for (const child of scene.items ?? []) {
            const item = child as { x?: number; y?: number; items?: unknown[]; marktype?: string; role?: string };
            const cx = x + (item.x ?? 0);
            const cy = y + (item.y ?? 0);
            // The group of an entry: a symbol and a label
            if (entriesHere && item.role !== 'legend-entry' && item.items != null && item.marktype == null) {
                const marks = item.items as { marktype?: string }[];
                if (marks.some(mark => mark.marktype === 'symbol')) {
                    entries.push({ x: cx, y: cy });
                    continue;
                }
            }
            visit(child, item.marktype == null ? cx : x, item.marktype == null ? cy : y, entriesHere);
        }
    };
    // The view draws the root group at its origin, the padding that autosize fits around the plot
    const [left, top] = view.origin();
    visit((view.scenegraph() as unknown as { root: unknown }).root, left, top, false);
    return entries;
}

describe('the legend row of charts', () => {
    const elements: HTMLElement[] = [];
    const views: View[] = [];
    afterEach(() => {
        for (const view of views.splice(0)) view.finalize();
        for (const element of elements.splice(0)) element.remove();
    });

    // A card of 640px has a row of four entries, one of 400px two rows of two
    it.each([['line', 640, 1], ['area', 640, 1], ['area', 400, 2]] as const)('lays out the series of a %s in a card of %ipx in %i rows, like the charts of the app', async (mark, width, rows) => {
        const { expressionInterpreter } = await loadVega();
        const spec = {
            mark,
            encoding: {
                x: { field: 'week', type: 'temporal' },
                y: { field: 'sessions', type: 'quantitative', ...(mark === 'area' ? { stack: true } : {}) },
                color: { field: 'channel', type: 'nominal' },
            },
        } as TopLevelSpec;
        // The passes and the embed of VegaLiteView
        const { embed } = await loadVega();
        const binding = injectVegaLiteCrossFilter(spec, '_rownum', Object.keys(ROWS[0]));
        const runtimeSpec = {
            ...withViewEncodings(withCrosshair(withChartLook(binding.spec), ROWS)),
            width: 'container',
            height: 'container',
            autosize: { type: 'fit', contains: 'padding', resize: false },
        } as TopLevelSpec;
        const config = createChartConfig(LIGHT_CHART_COLORS, 'sans-serif');
        const tooltipConfig = { ...config, mark: { ...config.mark, tooltip: true } };

        const element = document.createElement('div');
        element.style.width = `${width}px`;
        element.style.height = '320px';
        document.body.appendChild(element);
        elements.push(element);
        let domains: VegaStableScaleDomain[] = [];
        const result = await embed(element, runtimeSpec, createEmbedOptions(LIGHT_CHART_COLORS, expressionInterpreter, tooltipConfig, compiled => {
            const stable = injectVegaStableScaleDomains(patchChartSpec(compiled));
            domains = stable.domains;
            return stable.spec;
        }));
        const view = result.view;
        views.push(view);
        const updater = new VegaCrossFilterUpdater(view, binding.sourceDatasetName, ROWS, binding.maskDatasetName, binding.maskActiveSignalName, () => { }, domains);
        updater.update({ active: false, rows: [] });
        for (let i = 0; i < 5; ++i) await view.runAsync();

        const entries = legendEntries(view);
        expect(entries).toHaveLength(CHANNELS.length);
        // Every entry at its own place, none above the view
        expect(new Set(entries.map(entry => `${entry.x},${entry.y}`)).size).toBe(CHANNELS.length);
        expect(Math.min(...entries.map(entry => entry.y))).toBeGreaterThanOrEqual(0);
        expect(new Set(entries.map(entry => entry.y)).size).toBe(rows);
    });
});
