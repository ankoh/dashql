export enum EdgeType {
    // Angle is multiple of 90
    West = 0,
    South = 1,
    East = 2,
    North = 3,
    // Vertical layouts: North/South, then East/West, then North/South
    SouthWestSouth = 12,
    SouthEastSouth = 13,
    NorthEastNorth = 14,
    NorthWestNorth = 15,
    // Horizontal layouts: East/West, then North/South, then East/West
    WestSouthWest = 16,
    EastSouthEast = 17,
    EastNorthEast = 18,
    WestNorthWest = 19,
}

/// The sector of the direction from one point to another: West, South, East or North [0, 4[ on a multiple of 90
/// degrees, else SouthWest, SouthEast, NorthEast or NorthWest [4, 8[.
/// Atan2 circle https://commons.wikimedia.org/wiki/File:Atan2_circle.svg
function selectSector(fromX: number, fromY: number, toX: number, toY: number): number {
    const angle = (Math.atan2(toY - fromY, toX - fromX) * 180) / Math.PI;
    // atan2 returns 180 for a target straight west, which is the sector -2 (West) as well
    const sector = angle === 180 ? -2 : angle / 90; // [-2, 2[
    if (sector == Math.floor(sector)) {
        // One of [-2, -1, 0, 1, 2]
        return sector + 2; // [0, 4[
    } else {
        // We round the value, use the subsequent sector
        return Math.floor(sector) + 2 + 4; // [4, 8[
    }
}

/// Select the edge type of a horizontal layout
export function selectHorizontalEdgeType(fromX: number, fromY: number, toX: number, toY: number): EdgeType {
    const sector = selectSector(fromX, fromY, toX, toY);
    return sector >= 4 ? sector + 12 : sector; // [16, 20[
}

/// Select the edge type of a vertical layout
export function selectVerticalEdgeType(fromX: number, fromY: number, toX: number, toY: number): EdgeType {
    const sector = selectSector(fromX, fromY, toX, toY);
    return sector >= 4 ? sector + 8 : sector; // [12, 16[
}

export enum PathType {
    NONE,
    DIRECT,
    TWO_TURNS,
}

export class PathBuilder {
    /// The path type
    pathType: PathType;
    /// The path buffer
    path: Float64Array;
    /// The current size
    i: number;

    constructor() {
        this.pathType = PathType.NONE;
        this.path = new Float64Array(16);
        this.i = 0;
    }
    begin(x: number, y: number) {
        this.i = 0;
        this.path[0] = x;
        this.path[1] = y;
    }
    push(x: number, y: number) {
        this.i += 2;
        this.path[this.i] = x;
        this.path[this.i + 1] = y;
    }
    finish(pathType: PathType): PathBuilder {
        this.pathType = pathType;
        return this;
    }
    render(): string {
        const p = this.path;
        switch (this.pathType) {
            case PathType.NONE:
                return "";
            case PathType.DIRECT:
                return `M ${p[0]} ${p[1]} L ${p[2]} ${p[3]}`;
            case PathType.TWO_TURNS:
                return `M ${p[0]} ${p[1]} L ${p[2]} ${p[3]} Q ${p[4]} ${p[5]}, ${p[6]} ${p[7]} L ${p[8]} ${p[9]} Q ${p[10]} ${p[11]}, ${p[12]} ${p[13]} L ${p[14]} ${p[15]}`;
        }
    }
}

export function buildEdgePathBetweenRectangles(
    builder: PathBuilder,
    type: EdgeType,
    fromCenterX: number,
    fromCenterY: number,
    toCenterX: number,
    toCenterY: number,
    fromWidth: number,
    fromHeight: number,
    toWidth: number,
    toHeight: number,
    cornerRadius: number,
): PathBuilder {
    if (toCenterX - fromCenterX == 0 && toCenterY - fromCenterY == 0) {
        return builder;
    }
    const r = cornerRadius;

    // Note that North/South/East/West is a bit confusing here in the context of SVG:
    //  - We use North as North relative to the target coordinate system.
    //  - That means North == Larger Y, South == Smaller Y
    //  - This breaks intuition in SVG since there (0, 0) is in the top-left!
    //  - In SVG, don't assume that NORTH means an edge is going upwards!

    switch (type) {
        // DIRECT

        //  B
        //  |
        //  A
        case EdgeType.North:
            builder.begin(fromCenterX, fromCenterY + fromHeight / 2);
            builder.push(toCenterX, toCenterY - toHeight / 2);
            return builder.finish(PathType.DIRECT);

        //  A
        //  |
        //  B
        case EdgeType.South:
            builder.begin(fromCenterX, fromCenterY - fromHeight / 2);
            builder.push(toCenterX, toCenterY + toHeight / 2);
            return builder.finish(PathType.DIRECT);

        //  A-B
        case EdgeType.East:
            builder.begin(fromCenterX + fromWidth / 2, fromCenterY);
            builder.push(toCenterX - toWidth / 2, toCenterY);
            return builder.finish(PathType.DIRECT);

        //  B-A
        case EdgeType.West:
            builder.begin(fromCenterX - fromWidth / 2, fromCenterY);
            builder.push(toCenterX + toWidth / 2, toCenterY);
            return builder.finish(PathType.DIRECT);

        // 2 TURNS

        //   +-B
        //   |
        // A-+
        case EdgeType.EastNorthEast: {
            fromCenterX += fromWidth / 2;
            toCenterX -= toWidth / 2;
            const diffX = Math.abs(toCenterX - fromCenterX);
            const diffY = Math.abs(toCenterY - fromCenterY);
            const midX = fromCenterX + diffX / 2;
            builder.begin(fromCenterX, fromCenterY);
            builder.push(midX - Math.min(diffX / 2, r), fromCenterY);
            builder.push(midX, fromCenterY);
            builder.push(midX, fromCenterY + Math.min(diffY / 2, r));
            builder.push(midX, toCenterY - Math.min(diffY / 2, r));
            builder.push(midX, toCenterY);
            builder.push(midX + Math.min(diffX / 2, r), toCenterY);
            builder.push(toCenterX, toCenterY);
            return builder.finish(PathType.TWO_TURNS);
        }

        // A-+
        //   |
        //   +-B
        case EdgeType.EastSouthEast: {
            fromCenterX += fromWidth / 2;
            toCenterX -= toWidth / 2;
            const diffX = Math.abs(toCenterX - fromCenterX);
            const diffY = Math.abs(toCenterY - fromCenterY);
            const midX = fromCenterX + diffX / 2;
            builder.begin(fromCenterX, fromCenterY);
            builder.push(midX - Math.min(diffX / 2, r), fromCenterY);
            builder.push(midX, fromCenterY);
            builder.push(midX, fromCenterY - Math.min(diffY / 2, r));
            builder.push(midX, toCenterY + Math.min(diffY / 2, r));
            builder.push(midX, toCenterY);
            builder.push(midX + Math.min(diffX / 2, r), toCenterY);
            builder.push(toCenterX, toCenterY);
            return builder.finish(PathType.TWO_TURNS);
        }

        // A
        // |
        // +-+
        //   |
        //   B
        case EdgeType.SouthEastSouth: {
            fromCenterY -= fromHeight / 2;
            toCenterY += toHeight / 2;
            const diffX = Math.abs(toCenterX - fromCenterX);
            const diffY = Math.abs(toCenterY - fromCenterY);
            const midY = fromCenterY - diffY / 2;
            builder.begin(fromCenterX, fromCenterY);
            builder.push(fromCenterX, midY + Math.min(diffY / 2, r));
            builder.push(fromCenterX, midY);
            builder.push(fromCenterX + Math.min(diffX / 2, r), midY);
            builder.push(toCenterX - Math.min(diffX / 2, r), midY);
            builder.push(toCenterX, midY);
            builder.push(toCenterX, midY - Math.min(diffY / 2, r));
            builder.push(toCenterX, toCenterY);
            return builder.finish(PathType.TWO_TURNS);
        }

        //   A
        //   |
        // +-+
        // |
        // B
        case EdgeType.SouthWestSouth: {
            fromCenterY -= fromHeight / 2;
            toCenterY += toHeight / 2;
            const diffX = Math.abs(toCenterX - fromCenterX);
            const diffY = Math.abs(toCenterY - fromCenterY);
            const midY = fromCenterY - diffY / 2;
            builder.begin(fromCenterX, fromCenterY);
            builder.push(fromCenterX, midY + Math.min(diffY / 2, r));
            builder.push(fromCenterX, midY);
            builder.push(fromCenterX - Math.min(diffX / 2, r), midY);
            builder.push(toCenterX + Math.min(diffX / 2, r), midY);
            builder.push(toCenterX, midY);
            builder.push(toCenterX, midY - Math.min(diffY / 2, r));
            builder.push(toCenterX, toCenterY);
            return builder.finish(PathType.TWO_TURNS);
        }

        // B-+
        //   |
        //   +-A
        case EdgeType.WestNorthWest: {
            fromCenterX -= fromWidth / 2;
            toCenterX += toWidth / 2;
            const diffX = Math.abs(toCenterX - fromCenterX);
            const diffY = Math.abs(toCenterY - fromCenterY);
            const midX = fromCenterX - diffX / 2;
            builder.begin(fromCenterX, fromCenterY);
            builder.push(midX + Math.min(diffX / 2, r), fromCenterY);
            builder.push(midX, fromCenterY);
            builder.push(midX, fromCenterY + Math.min(diffY / 2, r));
            builder.push(midX, toCenterY - Math.min(diffY / 2, r));
            builder.push(midX, toCenterY);
            builder.push(midX - Math.min(diffX / 2, r), toCenterY);
            builder.push(toCenterX, toCenterY);
            return builder.finish(PathType.TWO_TURNS);
        }

        //   +-A
        //   |
        // B-+
        case EdgeType.WestSouthWest: {
            fromCenterX -= fromWidth / 2;
            toCenterX += toWidth / 2;
            const diffX = Math.abs(toCenterX - fromCenterX);
            const diffY = Math.abs(toCenterY - fromCenterY);
            const midX = fromCenterX - diffX / 2;
            builder.begin(fromCenterX, fromCenterY);
            builder.push(midX + Math.min(diffX / 2, r), fromCenterY);
            builder.push(midX, fromCenterY);
            builder.push(midX, fromCenterY - Math.min(diffY / 2, r));
            builder.push(midX, toCenterY + Math.min(diffY / 2, r));
            builder.push(midX, toCenterY);
            builder.push(midX - Math.min(diffX / 2, r), toCenterY);
            builder.push(toCenterX, toCenterY);
            return builder.finish(PathType.TWO_TURNS);
        }

        //   B
        //   |
        // +-+
        // |
        // A
        case EdgeType.NorthEastNorth: {
            fromCenterY += fromHeight / 2;
            toCenterY -= toHeight / 2;
            const diffX = Math.abs(toCenterX - fromCenterX);
            const diffY = Math.abs(toCenterY - fromCenterY);
            const midY = fromCenterY + diffY / 2;
            builder.begin(fromCenterX, fromCenterY);
            builder.push(fromCenterX, midY - Math.min(diffY / 2, r));
            builder.push(fromCenterX, midY);
            builder.push(fromCenterX + Math.min(diffX / 2, r), midY);
            builder.push(toCenterX - Math.min(diffX / 2, r), midY);
            builder.push(toCenterX, midY);
            builder.push(toCenterX, midY + Math.min(diffY / 2, r));
            builder.push(toCenterX, toCenterY);
            return builder.finish(PathType.TWO_TURNS);
        }

        // B
        // |
        // +-+
        //   |
        //   A
        case EdgeType.NorthWestNorth: {
            fromCenterY += fromHeight / 2;
            toCenterY -= toHeight / 2;
            const diffX = Math.abs(toCenterX - fromCenterX);
            const diffY = Math.abs(toCenterY - fromCenterY);
            const midY = fromCenterY + diffY / 2;
            builder.begin(fromCenterX, fromCenterY);
            builder.push(fromCenterX, midY - Math.min(diffY / 2, r));
            builder.push(fromCenterX, midY);
            builder.push(fromCenterX - Math.min(diffX / 2, r), midY);
            builder.push(toCenterX + Math.min(diffX / 2, r), midY);
            builder.push(toCenterX, midY);
            builder.push(toCenterX, midY + Math.min(diffY / 2, r));
            builder.push(toCenterX, toCenterY);
            return builder.finish(PathType.TWO_TURNS);
        }
    }
}
