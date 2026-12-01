import { describe, expect, it } from 'vitest';

import {
    buildEdgePathBetweenRectangles,
    EdgeType,
    PathBuilder,
    PathType,
    selectHorizontalEdgeType,
    selectVerticalEdgeType,
} from './graph_edges.js';

const WIDTH = 20;
const HEIGHT = 10;

type Port = 'north' | 'east' | 'south' | 'west';

/// The ports that an edge type leaves and enters
const PORTS: Record<EdgeType, [Port, Port]> = {
    [EdgeType.West]: ['west', 'east'],
    [EdgeType.South]: ['south', 'north'],
    [EdgeType.East]: ['east', 'west'],
    [EdgeType.North]: ['north', 'south'],
    [EdgeType.SouthWestSouth]: ['south', 'north'],
    [EdgeType.SouthEastSouth]: ['south', 'north'],
    [EdgeType.NorthEastNorth]: ['north', 'south'],
    [EdgeType.NorthWestNorth]: ['north', 'south'],
    [EdgeType.WestSouthWest]: ['west', 'east'],
    [EdgeType.EastSouthEast]: ['east', 'west'],
    [EdgeType.EastNorthEast]: ['east', 'west'],
    [EdgeType.WestNorthWest]: ['west', 'east'],
};

/// The port of a rectangle around a center, North is the larger y
function portPosition(port: Port, x: number, y: number): [number, number] {
    switch (port) {
        case 'north': return [x, y + HEIGHT / 2];
        case 'south': return [x, y - HEIGHT / 2];
        case 'east': return [x + WIDTH / 2, y];
        case 'west': return [x - WIDTH / 2, y];
    }
}

/// The first and the last point of a rendered path
function endpoints(path: string): [number, number][] {
    const numbers = path.match(/-?\d+(\.\d+)?/g)!.map(n => Number(n) + 0); // no -0
    return [numbers.slice(0, 2) as [number, number], numbers.slice(-2) as [number, number]];
}

describe('selectEdgeType', () => {
    it.each([
        [100, 0, EdgeType.East, EdgeType.East],
        [0, 100, EdgeType.North, EdgeType.North],
        [-100, 0, EdgeType.West, EdgeType.West],
        [0, -100, EdgeType.South, EdgeType.South],
        [100, 80, EdgeType.EastNorthEast, EdgeType.NorthEastNorth],
        [-100, -80, EdgeType.WestSouthWest, EdgeType.SouthWestSouth],
        [100, -80, EdgeType.EastSouthEast, EdgeType.SouthEastSouth],
        [-100, 80, EdgeType.WestNorthWest, EdgeType.NorthWestNorth],
    ])('selects the edge types towards (%d, %d)', (dx, dy, horizontal, vertical) => {
        expect(selectHorizontalEdgeType(0, 0, dx, dy)).toEqual(horizontal);
        expect(selectVerticalEdgeType(0, 0, dx, dy)).toEqual(vertical);
    });
});

describe('buildEdgePathBetweenRectangles', () => {
    const types = Object.values(EdgeType).filter((type): type is EdgeType => typeof type === 'number');

    it.each(types)('connects the ports of edge type %d', type => {
        const path = buildEdgePathBetweenRectangles(new PathBuilder(), type, 0, 0, 100, 80, WIDTH, HEIGHT, WIDTH, HEIGHT, 4);
        expect(path.pathType).toEqual(type < 4 ? PathType.DIRECT : PathType.TWO_TURNS);
        const [from, to] = PORTS[type];
        expect(endpoints(path.render())).toEqual([portPosition(from, 0, 0), portPosition(to, 100, 80)]);
    });

    it('renders a direct edge', () => {
        const path = buildEdgePathBetweenRectangles(new PathBuilder(), EdgeType.East, 0, 0, 100, 0, WIDTH, HEIGHT, WIDTH, HEIGHT, 4);
        expect(path.render()).toEqual('M 10 0 L 90 0');
    });

    it('renders nothing between rectangles at the same position', () => {
        const path = buildEdgePathBetweenRectangles(new PathBuilder(), EdgeType.East, 5, 5, 5, 5, WIDTH, HEIGHT, WIDTH, HEIGHT, 4);
        expect(path.render()).toEqual('');
    });
});
