import * as React from 'react';
import * as styles from './trace_log_panel.module.css';
import * as logStyles from '../diagnostics/logs/log_viewer.module.css';

import { List, useListRef } from 'react-window';

import { LogRecord } from '@akohn/dashql/platform/logger/log_buffer';
import { useLogger } from '../host/logger_provider.js';
import { useObservedSize } from '@akohn/dashql-react/components/size_observer';
import { AnchorAlignment, AnchorSide } from '@akohn/dashql-react/dom/anchored_position';
import { useKeyEvents } from '@akohn/dashql-react/dom/key_events';
import { TabHeader } from '@akohn/dashql-react/components/tab_header';
import { LogJsonModal } from '../diagnostics/logs/log_json_modal.js';
import { LogRow, LogRowProps, ROW_HEIGHT } from '../diagnostics/logs/log_viewer.js';

interface TraceLogPanelProps {
    traceId: number | null;
    title: string;
    /// Scrollless preview mode: the viewer auto-expands to fit its rows and caps at this many. Used
    /// by the script card. When unset the viewer fills its parent's height and scrolls.
    maxRows?: number;
}

/// The log records of one trace under a header with their row count
export const TraceLogPanel: React.FC<TraceLogPanelProps> = (props) => {
    if (props.traceId == null) {
        return (
            <>
                <TabHeader title={props.title} detail="0 rows" />
                <div className={styles.log_empty}>No logs available</div>
            </>
        );
    }
    return <TraceLogViewer traceId={props.traceId} title={props.title} maxRows={props.maxRows} />;
};

interface TraceLogViewerProps {
    traceId: number;
    title: string;
    maxRows?: number;
}

function TraceLogViewer(props: TraceLogViewerProps) {
    const logger = useLogger();

    // The records of the trace.
    // We append to a mutable array and bump a version, copying the array per record is quadratic.
    const filteredLogsRef = React.useRef<LogRecord[]>([]);
    const [filteredLogsVersion, setFilteredLogsVersion] = React.useState<number>(0);
    const filteredLogs = filteredLogsRef.current;

    // Track which log record to show in JSON modal (record and index as tuple)
    const [jsonModalState, setJsonModalState] = React.useState<[LogRecord | null, number]>([null, -1]);
    const [jsonModalRecord, jsonModalRecordIndex] = jsonModalState;

    // Close the modal
    const closeJsonModal = React.useCallback(() => {
        setJsonModalState([null, -1]);
    }, []);

    // Subscribe to the records of the trace
    React.useEffect(() => {
        const traceId = props.traceId;
        const initialLogs = logger.buffer.collectTraceLogs(traceId);
        filteredLogsRef.current = initialLogs;
        setFilteredLogsVersion(v => v + 1);

        const observer = (record: LogRecord) => {
            initialLogs.push(record);
            setFilteredLogsVersion(v => v + 1);
        };
        logger.buffer.subscribeTrace(traceId, observer);
        return () => logger.buffer.unsubscribeTrace(traceId, observer);
    }, [props.traceId, logger]);

    // The number of rows currently displayed.
    const rowCount = filteredLogs.length;

    // Determine log container dimensions. When `maxRows` is set (scrollless preview mode), the
    // viewport auto-expands to fit the current rows (so it grows as logs stream in) and caps at
    // `maxRows` rows; beyond the cap the inner scrollbar is suppressed and the list stays pinned to
    // the last `maxRows` rows (see the scroll-to-last effect below), so the feed's own scroller
    // stays the only one. Otherwise the container stretches to its parent (height: 100%) and the
    // inner list is sized to the measured height so react-window has an explicit pixel viewport.
    const containerRef = React.useRef<HTMLDivElement>(null);
    const containerSize = useObservedSize(containerRef);
    const containerWidth = containerSize?.width ?? 200;
    const containerHeight = props.maxRows != null
        ? Math.min(rowCount, props.maxRows) * ROW_HEIGHT
        : (containerSize?.height ?? 0);

    // Scroll to the last row whenever rows arrive or the height changes
    const listRef = useListRef(null);
    React.useEffect(() => {
        if (!listRef.current || rowCount === 0) return;

        // We scroll synchronously and again on the next frame, once react-window has committed the
        // freshly-appended rows, so the view reliably sticks to the bottom as new logs stream in.
        const scrollToLast = () => listRef.current?.scrollToRow({ index: rowCount - 1, align: 'end' });
        scrollToLast();
        const raf = requestAnimationFrame(scrollToLast);
        return () => cancelAnimationFrame(raf);
    }, [containerHeight, filteredLogsVersion, listRef, rowCount]);

    // Helper to show JSON modal for a log record
    const showJsonRecord = React.useCallback((rowIndex: number) => {
        const record = filteredLogs[rowIndex] ?? null;
        if (record) {
            setJsonModalState([record, rowIndex]);
        }
    }, [filteredLogs]);

    // Navigate to previous log record
    const showPreviousRecord = React.useCallback(() => {
        if (jsonModalRecordIndex <= 0) return;
        showJsonRecord(jsonModalRecordIndex - 1);
    }, [jsonModalRecordIndex, showJsonRecord]);

    // Navigate to next log record
    const showNextRecord = React.useCallback(() => {
        if (jsonModalRecordIndex >= filteredLogs.length - 1) return;
        showJsonRecord(jsonModalRecordIndex + 1);
    }, [jsonModalRecordIndex, showJsonRecord, filteredLogs]);

    // Keyboard navigation when modal is open
    useKeyEvents(
        jsonModalRecord
            ? [
                {
                    key: 'ArrowUp',
                    callback: (e: KeyboardEvent) => {
                        e.preventDefault();
                        e.stopPropagation();
                        showPreviousRecord();
                    },
                },
                {
                    key: 'ArrowDown',
                    callback: (e: KeyboardEvent) => {
                        e.preventDefault();
                        e.stopPropagation();
                        showNextRecord();
                    },
                },
            ]
            : []
    );

    // Scroll to the selected row when it changes
    React.useEffect(() => {
        if (jsonModalRecordIndex >= 0 && listRef.current) {
            listRef.current.scrollToRow({
                index: jsonModalRecordIndex,
                align: 'center',
            });
        }
    }, [jsonModalRecordIndex, listRef]);

    // Row props
    const rowProps = React.useMemo<LogRowProps>(() => ({
        logger,
        showJsonRecord,
        selectedRecordIndex: jsonModalRecordIndex,
        filteredLogs,
    }), [logger, showJsonRecord, jsonModalRecordIndex, filteredLogs]);

    const shownRows = props.maxRows != null ? Math.min(rowCount, props.maxRows) : rowCount;
    const detail = shownRows < rowCount
        ? `${shownRows} of ${rowCount} rows`
        : `${rowCount} ${rowCount === 1 ? 'row' : 'rows'}`;
    const grid = (
        <div
            className={logStyles.log_grid_container}
            ref={containerRef}
            style={{ height: props.maxRows != null ? containerHeight : '100%', position: 'relative' }}
            data-testid="trace-log-viewport"
        >
            <List
                listRef={listRef}
                // In scrollless preview mode (`maxRows`) the viewport is pinned to the last rows
                // and the feed's own scroller is the only one, so suppress the inner scrollbar.
                // Otherwise scroll normally — pass 'auto' explicitly rather than `undefined`, which
                // would override react-window's default `overflowY: 'auto'` and disable scrolling.
                style={{ width: containerWidth, height: containerHeight, overflowY: props.maxRows != null ? 'hidden' : 'auto' }}
                rowCount={rowCount}
                rowHeight={ROW_HEIGHT}
                rowComponent={LogRow}
                rowProps={rowProps}
            />
        </div>
    );
    return (
        <>
            <TabHeader title={props.title} detail={detail} />
            {props.maxRows != null ? grid : <div className={styles.log_viewer_fill}>{grid}</div>}
            <LogJsonModal
                record={jsonModalRecord}
                recordIndex={jsonModalRecordIndex}
                maxIndex={filteredLogs.length - 1}
                anchorRef={containerRef}
                align={AnchorAlignment.Start}
                side={AnchorSide.OutsideLeft}
                onClose={closeJsonModal}
                onPrevious={showPreviousRecord}
                onNext={showNextRecord}
            />
        </>
    );
}
