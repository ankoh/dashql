/// A count with its noun, e.g. `1 row`, `1,234 rows`
export function countOf(count: number, noun: string): string {
    return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;
}
