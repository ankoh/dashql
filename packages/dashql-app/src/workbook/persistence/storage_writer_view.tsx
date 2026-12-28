import * as React from 'react';
import * as styles from './storage_writer_view.module.css';
import { InspectorDetail, InspectorEmpty, InspectorOverlay, inspectorRowClassName } from '@akohn/dashql-react/components/inspector_overlay';

import { List, useListCallbackRef } from 'react-window';
import type { RowComponentProps } from 'react-window';
import { XIcon, ChevronUpIcon, ChevronDownIcon } from '@akohn/dashql-react/components/symbol_icon';

import { Button, ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { AnchoredOverlay } from '@akohn/dashql-react/components/anchored_overlay';
import { OverlaySize } from '@akohn/dashql-react/components/overlay';
import { AnchorAlignment, AnchorSide } from '@akohn/dashql-react/dom/anchored_position';
import { JsonView } from '@akohn/dashql-react/components/json/json_view';
import { useRuntime, useStorage } from '@akohn/dashql-react/hooks';
import type { StorageKeyStatistics } from '@akohn/dashql';
import { formatBytes, formatMilliseconds } from '@akohn/dashql-react/format/format';
import { useObservedSize } from '@akohn/dashql-react/components/size_observer';
import { useKeyEvents } from '@akohn/dashql-react/dom/key_events';
import { VerticalScrollShadows } from '@akohn/dashql-react/components/vertical_scroll_shadows';

export const ROW_HEIGHT = 32;

/// How often the view reads the statistics of the writer while it shows them
export const STATISTICS_POLL_MS = 500;

/// What changes when the statistics change
function statisticsSignature(statistics: readonly StorageKeyStatistics[]): string {
    return statistics.map(({ key, statistics: s }) => `${key}:${s.scheduledWrites}:${s.writes}:${s.lastWriteMs ?? ''}`).join('\n');
}

/// A row: the statistics of a key, its label is the key without the id of the active workbook, shown in the Key column
/// (the full key stays in the row tooltip and the detail modal)
export type StorageWriterEntry = StorageKeyStatistics;

export interface StorageWriterRowProps {
    entries: StorageWriterEntry[];
    showDetail: (rowIndex: number) => void;
    selectedIndex: number;
}

export const StorageWriterRow = (props: RowComponentProps<StorageWriterRowProps>) => {
    const { entries, showDetail, selectedIndex } = props;
    const rowIndex = props.index;
    const entry = entries[rowIndex];

    if (!entry) {
        return <div style={props.style} />;
    }

    const isSelected = rowIndex === selectedIndex;
    return (
        <div
            className={inspectorRowClassName(isSelected)}
            data-selected={isSelected || undefined}
            style={props.style}
            onClick={() => showDetail(rowIndex)}
        >
            <div className={styles.stat_row_main}>
                <div className={styles.stat_cell_key} title={entry.key}>
                    {entry.label}
                </div>
                <div className={styles.stat_cell_tasks}>
                    {entry.statistics.scheduledWrites}
                </div>
                <div className={styles.stat_cell_writes}>
                    {entry.statistics.writes}
                </div>
                <div className={styles.stat_cell_time}>
                    {formatMilliseconds(entry.statistics.writeTimeMs)}
                </div>
                <div className={styles.stat_cell_bytes}>
                    {formatBytes(entry.statistics.writtenBytes)}
                </div>
            </div>
        </div>
    );
};

function buildEntries(statistics: readonly StorageKeyStatistics[]): StorageWriterEntry[] {
    // Sort by last write ascending, the list scrolls to its end where the most recent write is.
    // Entries with no write come first.
    return [...statistics].sort((a, b) => (a.statistics.lastWriteMs ?? -1) - (b.statistics.lastWriteMs ?? -1));
}

function entryToObject(entry: StorageWriterEntry): object {
    const { lastWriteMs, ...statistics } = entry.statistics;
    return { key: entry.key, ...statistics, lastWrite: lastWriteMs == null ? null : new Date(lastWriteMs).toISOString() };
}

export function StorageWriterView(props: { workbookId: string | null; onClose: () => void; }) {
    const { workbookId } = props;

    // The statistics change with every write, the view reads them while it shows them
    const storageWriter = useRuntime().storage;
    const read = React.useCallback(() => workbookId == null ? [] : storageWriter.getStatistics(workbookId), [storageWriter, workbookId]);
    const [statistics, setStatistics] = React.useState<StorageKeyStatistics[]>(read);
    React.useEffect(() => {
        let signature = '';
        const update = () => {
            const next = read();
            const nextSignature = statisticsSignature(next);
            if (nextSignature === signature) return;
            signature = nextSignature;
            setStatistics(next);
        };
        update();
        const poll = setInterval(update, STATISTICS_POLL_MS);
        return () => clearInterval(poll);
    }, [read]);

    // The writes of the workbook that failed and why they wait, the writer retries the failed ones
    const storage = useStorage();
    const failed = (storage?.failedWrites ?? []).filter(write => write.workbookId === workbookId);
    // The writes whose target is gone, e.g. a moved workbook folder: the writer stopped retrying them, the user drops them
    const gone = failed.filter(write => write.permanent);
    const discardGone = React.useCallback(() => storageWriter.discardWrites(gone.map(write => write.key)), [storageWriter, gone]);
    const held = [...new Set((storage?.blocked ?? []).filter(blocked => blocked.workbookId === workbookId).map(blocked => blocked.reason as string))];
    if (storage?.stopped) held.unshift('stopped');

    // Build sorted entries from the statistics of the active workbook
    const entries = React.useMemo<StorageWriterEntry[]>(() => buildEntries(statistics), [statistics]);

    // Container size for the virtual list
    const containerRef = React.useRef<HTMLDivElement>(null);
    const containerSize = useObservedSize(containerRef);
    const containerWidth = containerSize?.width ?? 200;
    const containerHeight = containerSize?.height ?? 100;

    // The detail modal shows the entry of a key, the poll may move the entry to another row and updates its statistics
    const [modalKey, setModalKey] = React.useState<string | null>(null);
    const modalIndex = modalKey == null ? -1 : entries.findIndex(entry => entry.key === modalKey);
    const modalEntry = entries[modalIndex] ?? null;

    const closeRef = React.useRef<HTMLButtonElement>(null);
    const closeModal = React.useCallback(() => setModalKey(null), []);

    const showDetail = React.useCallback((rowIndex: number) => {
        const entry = entries[rowIndex];
        if (entry) {
            setModalKey(entry.key);
        }
    }, [entries]);

    const showPrevious = React.useCallback(() => {
        if (modalIndex <= 0) return;
        showDetail(modalIndex - 1);
    }, [modalIndex, showDetail]);

    const showNext = React.useCallback(() => {
        if (modalIndex >= entries.length - 1) return;
        showDetail(modalIndex + 1);
    }, [modalIndex, entries.length, showDetail]);

    // Keyboard navigation when modal is open
    useKeyEvents(
        modalEntry
            ? [
                {
                    key: 'ArrowUp',
                    callback: (e: KeyboardEvent) => {
                        e.preventDefault();
                        e.stopPropagation();
                        showPrevious();
                    },
                    capture: true,
                },
                {
                    key: 'ArrowDown',
                    callback: (e: KeyboardEvent) => {
                        e.preventDefault();
                        e.stopPropagation();
                        showNext();
                    },
                    capture: true,
                },
            ]
            : []
    );

    // Auto-scroll to bottom when entries change; scroll to selected row when modal opens
    const [listApi, setListApi] = useListCallbackRef(null);
    const getScrollElement = React.useCallback(() => listApi?.element ?? null, [listApi]);
    React.useEffect(() => {
        if (modalIndex >= 0 && listApi) {
            listApi.scrollToRow({ index: modalIndex, align: 'center' });
        } else if (listApi && entries.length > 0) {
            listApi.scrollToRow({ index: entries.length - 1, align: 'end' });
        }
    }, [entries, modalIndex, listApi]);

    const rowProps = React.useMemo<StorageWriterRowProps>(() => ({
        entries,
        showDetail,
        selectedIndex: modalIndex,
    }), [entries, showDetail, modalIndex]);

    const modalObject = React.useMemo<object | null>(
        () => modalEntry ? entryToObject(modalEntry) : null,
        [modalEntry]
    );

    return (
        <>
            <InspectorOverlay
                title="Storage Writer"
                status={(
                    <>
                        {held.length > 0 && <div className={styles.status_held}>Held: {held.join(', ')}</div>}
                        {failed.length > 0 && (
                            <div className={styles.status_failed}>
                                {failed.length === 1 ? '1 write failed' : `${failed.length} writes failed`}: {failed[0].error}
                            </div>
                        )}
                        {gone.length > 0 && (
                            <Button
                                size={ButtonSize.Small}
                                variant={ButtonVariant.Danger}
                                aria-label="Discard the failed writes"
                                onClick={discardGone}
                            >
                                Discard
                            </Button>
                        )}
                    </>
                )}
                actions={(
                    <>
                        <IconButton
                            ref={closeRef}
                            variant={ButtonVariant.Invisible}
                            aria-label="close-overlay"
                            onClick={props.onClose}
                        >
                            <XIcon />
                        </IconButton>
                    </>
                )}
                columns={(
                    <div className={styles.stat_header_main}>
                        <div className={styles.stat_cell_key}>Key</div>
                        <div className={styles.stat_cell_tasks}>Tasks</div>
                        <div className={styles.stat_cell_writes}>Writes</div>
                        <div className={styles.stat_cell_time}>Time</div>
                        <div className={styles.stat_cell_bytes}>Bytes</div>
                    </div>
                )}
                columnsClassName={styles.stat_list}
                bodyClassName={styles.stat_list}
                bodyRef={containerRef}
            >
                {entries.length === 0 ? (
                    <InspectorEmpty>
                        {workbookId == null ? 'Select a workbook to see its storage writes' : 'Nothing to see here'}
                    </InspectorEmpty>
                ) : (
                    <List
                        listRef={setListApi}
                        style={{ width: containerWidth, height: containerHeight }}
                        rowCount={entries.length}
                        rowHeight={ROW_HEIGHT}
                        rowComponent={StorageWriterRow}
                        rowProps={rowProps}
                    />
                )}
                <VerticalScrollShadows
                    getScrollElement={getScrollElement}
                    refreshKey={entries.length}
                />
            </InspectorOverlay>
            <AnchoredOverlay
                renderAnchor={null}
                anchorRef={containerRef}
                returnFocusRef={closeRef}
                open={modalEntry !== null}
                onClose={closeModal}
                width={OverlaySize.L}
                align={AnchorAlignment.Start}
                side={AnchorSide.OutsideLeft}
            >
                <InspectorDetail
                    sidebarTop={(
                        <>
                            <IconButton
                                variant={ButtonVariant.Invisible}
                                aria-label="Close"
                                onClick={closeModal}
                            >
                                <XIcon />
                            </IconButton>
                        </>
                    )}
                    sidebarBottom={(
                        <>
                            <IconButton
                                variant={ButtonVariant.Invisible}
                                aria-label="Previous entry"
                                onClick={showPrevious}
                                disabled={modalIndex <= 0}
                            >
                                <ChevronUpIcon />
                            </IconButton>
                            <IconButton
                                variant={ButtonVariant.Invisible}
                                aria-label="Next entry"
                                onClick={showNext}
                                disabled={modalIndex >= entries.length - 1}
                            >
                                <ChevronDownIcon />
                            </IconButton>
                        </>
                    )}
                >
                    {modalObject && <JsonView value={modalObject} />}
                </InspectorDetail>
            </AnchoredOverlay>
        </>
    );
}
