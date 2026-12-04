import { compile } from 'vega-lite';
import { describe, expect, it } from 'vitest';

import { withHoverMarks, withoutWindowResize } from './vegalite_theme.js';

describe('withoutWindowResize', () => {
    it('keeps only the container resize of a size of container', () => {
        const compiled = compile({
            width: 'container',
            height: 'container',
            data: { values: [] },
            mark: 'line',
            encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'y', type: 'quantitative' } },
        }).spec;
        const events = (spec: typeof compiled) => (spec.signals ?? []).flatMap(signal =>
            'on' in signal && signal.on != null ? signal.on.map(update => `${signal.name} ${String(update.events)}`) : []);
        // Vega-Lite fits the size on both events
        expect(events(compiled)).toEqual(expect.arrayContaining(['width window:resize', 'width container:resize']));
        const patched = withoutWindowResize(compiled);
        expect(events(patched).filter(event => event.endsWith('window:resize'))).toEqual([]);
        expect(events(patched)).toEqual(expect.arrayContaining(['width container:resize', 'height container:resize']));
    });

    it('returns a spec without signals as it is', () => {
        const compiled = compile({ data: { values: [] }, mark: 'point', encoding: {} }).spec;
        const spec = { ...compiled, signals: undefined };
        expect(withoutWindowResize(spec)).toBe(spec);
    });
});

describe('withHoverMarks', () => {
    type Mark = { type: string; name?: string; style?: string[]; encode?: Record<string, Record<string, unknown>>; marks?: Mark[] };
    const marksOf = (spec: { marks?: unknown }): Mark[] => (spec.marks ?? []) as Mark[];

    it('lightens a bar under the pointer and restores it on the update', () => {
        const compiled = compile({
            data: { values: [] },
            mark: { type: 'bar', tooltip: true },
            encoding: { x: { field: 'a', type: 'nominal' }, y: { field: 'b', type: 'quantitative' } },
        }).spec;
        const bars = marksOf(withHoverMarks(compiled)).find(mark => mark.type === 'rect')!;
        expect(bars.encode!.hover).toEqual({ fillOpacity: { value: 0.75 } });
        expect(bars.encode!.update.fillOpacity).toEqual({ value: 1 });
    });

    it('gives points a target of 24px with their tooltip, in the groups of a facet too', () => {
        const compiled = compile({
            data: { values: [] },
            facet: { field: 'f', type: 'nominal' },
            spec: {
                mark: { type: 'point', tooltip: true },
                encoding: { x: { field: 'a', type: 'quantitative' }, y: { field: 'b', type: 'quantitative' } },
            },
        }).spec;
        const groups = marksOf(withHoverMarks(compiled)).filter(mark => mark.type === 'group' && mark.marks != null);
        const inner = groups.flatMap(group => group.marks ?? []);
        const points = inner.find(mark => mark.type === 'symbol' && mark.style?.includes('point'))!;
        const target = inner.find(mark => mark.name === `${points.name}_target`)!;
        expect(target.encode!.update).toMatchObject({ size: { value: 452 }, fill: { value: 'transparent' }, tooltip: points.encode!.update.tooltip });
        expect(inner.indexOf(target)).toBe(inner.indexOf(points) + 1);
    });

    it('returns a spec without bars and points as it is', () => {
        const compiled = compile({ data: { values: [] }, mark: 'line', encoding: { x: { field: 'a', type: 'quantitative' } } }).spec;
        expect(withHoverMarks(compiled)).toBe(compiled);
    });
});
