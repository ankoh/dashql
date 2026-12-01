/// The shift along one axis that moves a span into the space between `low` and `high`, as little as possible, 0 when it
/// is there already. A span larger than the space shows its start. A list scrolls by the negative shift, a canvas pans
/// by it.
export function revealShift(start: number, size: number, low: number, high: number): number {
    if (start >= low && start + size <= high) return 0;
    if (start < low || size > high - low) return low - start;
    return high - (start + size);
}
