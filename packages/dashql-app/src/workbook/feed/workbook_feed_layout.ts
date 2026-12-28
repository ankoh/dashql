import * as React from 'react';
import { flushSync } from 'react-dom';

import { useListRef } from 'react-window';

import { useObservedSize } from '@akohn/dashql-react/components/size_observer';
import { useScrollbarWidth } from '@akohn/dashql-react/dom/scrollbar';

interface FeedLayoutEntry {
    scriptId: number;
    estimatedHeight: number;
}

/// The space above the first script without a head of the feed
export const FEED_TOP_PADDING = 32;
/// The space between the label of a section and its content, the gap of `StageSection`
export const FEED_LABEL_GAP = 12;
/// The space above the first script. The head of the feed ends with the label of the scripts, the first script stands
/// below it like the content of a section below its label.
export function feedTopSpace(topInset: number): number {
    return topInset > 0 ? topInset + FEED_LABEL_GAP : FEED_TOP_PADDING;
}
/// The space between two scripts, the add buttons of the scripts sit in it
export const FEED_GAP = 32;
/// The space below the last script, it holds the add button below the last script
export const FEED_END_PADDING = 32;
/// The height of a script that is not measured yet, at least its header
const MIN_ENTRY_HEIGHT = 40;

/// The heights of the rows of the feed, one row per script.
/// A row is the card of the script and the space that follows it, the first row also holds the space above the feed
/// and the inputs of the workbook in it.
/// The cards of the rows are measured, the spaces are added here.
export class FeedRowHeightCache {
    private readonly measuredHeights = new Map<number, number>();
    /// The mean amount that the measured scripts exceed their estimates by.
    /// The estimate only counts the editor lines, the results of a script make its card taller.
    /// react-window sizes the list by extrapolating the rows it has laid out, the measured rows around the viewport.
    /// With the unmeasured rows at their bare estimate, the list grows far taller than its rows,
    /// and a scroll into that excess shows an empty feed.
    private estimateCorrection = 0;
    /// The height of the prompt that floats over the bottom of the feed, the last script scrolls clear of it
    private bottomInset = 0;
    /// The height of the inputs of the workbook above the first script, they scroll with the scripts
    private topInset = 0;

    constructor(
        private entries: FeedLayoutEntry[],
        /// Called after a height changed, with how far the row at the top of the viewport moved
        private readonly onChange: (scrollShift: number) => void = () => {},
        private readonly getScrollOffset: () => number = () => 0,
    ) {}

    updateEntries(entries: FeedLayoutEntry[]) {
        if (entries !== this.entries) {
            this.entries = entries;
            this.updateEstimateCorrection();
        }
    }

    /// Set the height of the prompt over the bottom of the feed
    setBottomInset(inset: number): void {
        this.bottomInset = inset;
    }

    /// Set the height of the inputs above the first script
    setTopInset(inset: number): void {
        this.topInset = inset;
    }

    private updateEstimateCorrection() {
        let excess = 0;
        let measured = 0;
        for (const entry of this.entries) {
            const height = this.measuredHeights.get(entry.scriptId);
            if (height == null) continue;
            excess += height - entry.estimatedHeight;
            ++measured;
        }
        this.estimateCorrection = measured === 0 ? 0 : excess / measured;
    }

    private getEntryHeight(entry: FeedLayoutEntry) {
        return this.measuredHeights.get(entry.scriptId)
            ?? Math.max(MIN_ENTRY_HEIGHT, Math.round(entry.estimatedHeight + this.estimateCorrection));
    }

    /// The space of a row above its card
    private getLeadingSpace(index: number) {
        return index === 0 ? feedTopSpace(this.topInset) : 0;
    }

    /// The space of a row below its card
    private getTrailingSpace(index: number) {
        return index === this.entries.length - 1 ? FEED_END_PADDING + this.bottomInset : FEED_GAP;
    }

    getAverageRowHeight() {
        if (this.entries.length === 0) return MIN_ENTRY_HEIGHT;
        let total = feedTopSpace(this.topInset) + FEED_END_PADDING + this.bottomInset + (this.entries.length - 1) * FEED_GAP;
        for (const entry of this.entries) total += this.getEntryHeight(entry);
        return total / this.entries.length;
    }

    getRowHeight(index: number) {
        const entry = this.entries[index];
        if (entry == null) return undefined;
        return this.getLeadingSpace(index) + this.getEntryHeight(entry) + this.getTrailingSpace(index);
    }

    /// The offset of a row from the top of the list, the sum of the rows above it
    getRowOffset(index: number) {
        let offset = 0;
        for (let i = 0; i < index; ++i) {
            offset += this.getRowHeight(i) ?? this.getAverageRowHeight();
        }
        return offset;
    }

    /// The top and the bottom of the card of a script in the list, without the spaces around it
    getEntrySpan(index: number): [number, number] {
        const top = this.getRowOffset(index) + this.getLeadingSpace(index);
        const entry = this.entries[index];
        return [top, top + (entry != null ? this.getEntryHeight(entry) : 0)];
    }

    /// The index of the row at a scroll offset
    private getRowAtOffset(scrollOffset: number) {
        let bottom = 0;
        for (let i = 0; i < this.entries.length; ++i) {
            bottom += this.getRowHeight(i) ?? 0;
            if (bottom > scrollOffset) return i;
        }
        return Math.max(0, this.entries.length - 1);
    }

    /// Store the measured heights of the cards of rows, by the index of the row. A card without height is not shown.
    /// Measuring a row also changes the estimates of the unmeasured rows, the shift covers all rows above the viewport.
    setRowHeights(heights: Iterable<readonly [index: number, height: number]>) {
        const anchor = this.getRowAtOffset(this.getScrollOffset());
        const anchorOffset = this.getRowOffset(anchor);
        let changed = false;
        for (const [index, height] of heights) {
            const entry = this.entries[index];
            if (entry == null || height <= 0 || this.measuredHeights.get(entry.scriptId) === height) continue;
            this.measuredHeights.set(entry.scriptId, height);
            changed = true;
        }
        if (!changed) return;
        this.updateEstimateCorrection();
        this.onChange(this.getRowOffset(anchor) - anchorOffset);
    }
}

/// The space kept around a revealed script
export const REVEAL_MARGIN = 16;

/// The layout of the feed. `bottomInset` is the height of the prompt that floats over the bottom of the feed, `topInset`
/// the height of the inputs above the first script. A feed that is not `active` is hidden and keeps the heights of its
/// cards, and with them its scroll position: its cards are lower without their editors.
export function useWorkbookFeedLayout(entries: FeedLayoutEntry[], bottomInset = 0, topInset = 0, active = true) {
    const activeRef = React.useRef(active);
    activeRef.current = active;
    const listContainerRef = React.useRef<HTMLDivElement>(null);
    const listRef = useListRef(null);
    const [heightsVersion, setHeightsVersion] = React.useState(0);
    const rowHeightsRef = React.useRef<FeedRowHeightCache | null>(null);
    const pendingScrollShift = React.useRef(0);
    if (rowHeightsRef.current == null) {
        rowHeightsRef.current = new FeedRowHeightCache(entries, scrollShift => {
            pendingScrollShift.current += scrollShift;
            setHeightsVersion(version => version + 1);
        }, () => listRef.current?.element?.scrollTop ?? 0);
    }
    rowHeightsRef.current.updateEntries(entries);
    rowHeightsRef.current.setBottomInset(bottomInset);
    rowHeightsRef.current.setTopInset(topInset);
    const rowHeightCache = rowHeightsRef.current;
    // One size observer measures the cards of the feed. After each render, the list hands it the rows that it shows,
    // each marked with its index (`data-react-window-index`), and the observer watches the card in each row.
    // The browser reports the sizes after the layout and before the paint. All heights of one report go into the cache
    // together and the feed renders once, right away: a render after the paint would show the rows below a grown card
    // at their old place for a frame. A card stays observed while its row shows, the list hands over its rows again
    // after every measure: a card observed anew would report again, and during a report only in the next frame.
    const [cardObserver] = React.useState(() => {
        const cards = new Set<Element>();
        const observer = new ResizeObserver(reports => {
            // The cards report again once the feed shows and mounts their editors
            if (!activeRef.current) return;
            flushSync(() => rowHeightCache.setRowHeights(reports.flatMap(report => {
                const index = report.target.parentElement?.getAttribute('data-react-window-index');
                return index == null ? [] : [[Number(index), Math.ceil(report.borderBoxSize[0].blockSize)] as const];
            })));
        });
        return {
            observeRowElements: (rows: Element[] | NodeListOf<Element>) => {
                const shown = new Set(Array.from(rows, row => row.firstElementChild).filter(card => card != null));
                for (const card of cards) if (!shown.has(card)) { observer.unobserve(card); cards.delete(card); }
                for (const card of shown) if (!cards.has(card)) { observer.observe(card); cards.add(card); }
                return () => {};
            },
            disconnect: () => { observer.disconnect(); cards.clear(); },
        };
    });
    React.useEffect(() => cardObserver.disconnect, [cardObserver]);
    const rowHeights = React.useMemo(() => ({
        getAverageRowHeight: () => rowHeightCache.getAverageRowHeight(),
        getRowHeight: (index: number) => rowHeightCache.getRowHeight(index),
        // The type of react-window asks for it, the list itself doesn't call it
        setRowHeight: (index: number, height: number) => rowHeightCache.setRowHeights([[index, height]]),
        observeRowElements: cardObserver.observeRowElements,
        // eslint-disable-next-line react-hooks/exhaustive-deps -- the cache is mutable, a new object after a measure or a new inset makes the list read its heights again
    }), [rowHeightCache, cardObserver, heightsVersion, bottomInset, topInset]);
    // A row above the viewport changed its height: the rows in view stay in place.
    // The browser can't anchor the scroll position itself, the list positions its rows with transforms.
    React.useLayoutEffect(() => {
        const scrollShift = pendingScrollShift.current;
        pendingScrollShift.current = 0;
        const element = listRef.current?.element;
        if (scrollShift !== 0 && element != null) element.scrollTop += scrollShift;
    }, [heightsVersion, listRef]);
    // The feed comes back where it was. Hidden, it may be cut off at its end by a higher page, and the browser would
    // anchor the scroll position to a card whose editor mounts again.
    const shownAt = React.useRef<{ element: Element; scrollTop: number } | null>(null);
    React.useLayoutEffect(() => {
        const container = listContainerRef.current;
        if (!active || container == null) return;
        const element = listRef.current?.element;
        let anchorFrame: number | null = null;
        if (element != null && shownAt.current?.element === element) {
            element.style.overflowAnchor = 'none';
            element.scrollTop = shownAt.current.scrollTop;
            anchorFrame = requestAnimationFrame(() => { element.style.overflowAnchor = ''; });
        }
        // The container stays when the list mounts again for another workbook, scroll events only reach it captured
        const remember = () => {
            const list = listRef.current?.element;
            if (list != null) shownAt.current = { element: list, scrollTop: list.scrollTop };
        };
        container.addEventListener('scroll', remember, { capture: true, passive: true });
        return () => {
            container.removeEventListener('scroll', remember, { capture: true });
            if (anchorFrame != null) {
                cancelAnimationFrame(anchorFrame);
                element!.style.overflowAnchor = '';
            }
        };
    }, [active, listRef]);
    // The inputs changed their height: the scripts in view stay in place, unless the inputs are in view themselves
    const shownTopInset = React.useRef(topInset);
    React.useLayoutEffect(() => {
        const shift = topInset - shownTopInset.current;
        const element = listRef.current?.element;
        if (shift !== 0 && element != null && element.scrollTop > shownTopInset.current) element.scrollTop += shift;
        shownTopInset.current = topInset;
    }, [topInset, listRef]);
    const getEntrySpan = React.useCallback((index: number) => rowHeightCache.getEntrySpan(index), [rowHeightCache]);
    const listContainerSize = useObservedSize(listContainerRef);
    const listWidth = listContainerSize?.width ?? 0;
    const listHeight = listContainerSize?.height ?? 0;
    const listScrollbarInset = useScrollbarWidth();
    // The space that the scrollbar takes from the list, none for an overlay scrollbar
    const [listScrollbarGutter, setListScrollbarGutter] = React.useState(0);
    React.useLayoutEffect(() => {
        const element = listRef.current?.element;
        if (element != null) setListScrollbarGutter(element.offsetWidth - element.clientWidth);
    }, [listWidth, listRef]);

    return {
        listContainerRef,
        listRef,
        rowHeights,
        rowHeightsVersion: heightsVersion,
        getEntrySpan,
        listWidth,
        listHeight,
        listScrollbarInset,
        listScrollbarGutter,
    };
}
