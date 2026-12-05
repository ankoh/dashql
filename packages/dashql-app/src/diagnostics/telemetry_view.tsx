// The telemetry events of the app in the internals overlay, see docs/wip/telemetry.md: the events of an instance as a
// list, like the logs
import * as React from 'react';
import * as arrow from 'apache-arrow';
import type * as core from '@akohn/dashql';
import { List, useListCallbackRef } from 'react-window';
import type { RowComponentProps } from 'react-window';

import { ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { ChevronDownIcon, ChevronUpIcon, XIcon } from '@akohn/dashql-react/components/symbol_icon';
import { InspectorEmpty, InspectorOverlay, inspectorRowClassName } from '@akohn/dashql-react/components/inspector_overlay';
import { useObservedSize } from '@akohn/dashql-react/components/size_observer';
import { VerticalScrollShadows } from '@akohn/dashql-react/components/vertical_scroll_shadows';
import { AnchorAlignment, AnchorSide } from '@akohn/dashql-react/dom/anchored_position';
import { formatBytes } from '@akohn/dashql-react/format/format';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { listTelemetryFiles, readTelemetryFile, telemetryFolder, type TelemetryFileEntry } from '@akohn/dashql/platform/telemetry/telemetry_folder';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import { LogJsonModal } from './logs/log_json_modal.js';
import * as styles from './telemetry_view.module.css';

/// How often the tab reads the status of the recorder while it shows it
export const TELEMETRY_STATUS_POLL_MS = 1000;

const ROW_HEIGHT = 32;

/// The stored columns that the list shows, the detail of an event shows all of them
const TELEMETRY_LIST_COLUMNS = ['event_index', 'event_timestamp', 'kind', 'elapsed', 'outcome', 'error_code', 'attributes'];

/// An event of a telemetry file as it is stored: the columns of the schema under their names, in their order. A UUID
/// is its text, other binary ids their hex, a timestamp its ISO text in UTC, the attributes the JSON text as stored.
export type TelemetryRecord = Record<string, string | number | null>;

/// The events of a segment
export interface TelemetryFileEvents {
    /// The name of the segment
    name: string;
    events: TelemetryRecord[];
    /// Did the file end with an append that stopped halfway?
    torn: boolean;
}

/// An instance of the telemetry folder with its segments
export interface TelemetryInstance {
    instanceId: string;
    /// When it started, from its UUIDv7
    startedAt: number | null;
    /// The bytes of its segments
    size: number;
    /// The names of its segments, the first one first
    segments: string[];
}

/// The events of the instance that the tab shows
export interface TelemetryInstanceEvents {
    instanceId: string;
    /// The events of its segments in the order of the segments
    events: TelemetryRecord[];
    /// Did a segment end with an append that stopped halfway?
    torn: boolean;
}

function hex(bytes: Uint8Array): string {
    return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/// A value of a column as the record shows it
function storedValue(field: arrow.Field, value: unknown): string | number | null {
    if (value == null) return null;
    if (arrow.DataType.isFixedSizeBinary(field.type)) {
        const text = hex(value as Uint8Array);
        return field.metadata.get('ARROW:extension:name') === 'arrow.uuid'
            ? `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`
            : text;
    }
    if (arrow.DataType.isTimestamp(field.type)) return new Date(Number(value)).toISOString();
    if (typeof value === 'bigint') return Number(value);
    return value as string | number;
}

/// The events of the bytes of a segment, the batches up to an append that stopped halfway
export function readTelemetryEvents(name: string, bytes: Uint8Array): TelemetryFileEvents {
    const events: TelemetryRecord[] = [];
    let torn = false;
    try {
        for (const batch of arrow.RecordBatchReader.from(bytes)) {
            const fields = batch.schema.fields;
            for (let row = 0; row < batch.numRows; ++row) {
                const record: TelemetryRecord = {};
                fields.forEach((field, column) => {
                    record[field.name] = storedValue(field, batch.getChildAt(column)?.get(row));
                });
                events.push(record);
            }
        }
    } catch {
        torn = bytes.byteLength > 0;
    }
    return { name, events, torn };
}

/// The instances of the segments of the telemetry folder, the latest instance first
export function telemetryInstances(files: TelemetryFileEntry[]): TelemetryInstance[] {
    const instances = new Map<string, TelemetryInstance>();
    for (const file of files) {
        let instance = instances.get(file.instanceId);
        if (instance == null) {
            instance = { instanceId: file.instanceId, startedAt: file.startedAt, size: 0, segments: [] };
            instances.set(file.instanceId, instance);
        }
        instance.size += file.size;
        instance.segments.push(file.name);
    }
    // The files list the latest segment of an instance first
    for (const instance of instances.values()) instance.segments.reverse();
    return [...instances.values()];
}

function formatTime(ms: number | null): string {
    return ms == null ? '' : new Date(ms).toLocaleString();
}

interface TelemetryRowProps {
    events: TelemetryRecord[];
    selected: number;
    select: (row: number) => void;
}

function TelemetryRow(props: RowComponentProps<TelemetryRowProps>) {
    const event = props.events[props.index];
    if (event == null) {
        return <div style={props.style} />;
    }
    const selected = props.index === props.selected;
    return (
        <div
            className={inspectorRowClassName(selected)}
            data-testid="telemetry-row"
            data-selected={selected || undefined}
            style={props.style}
            onClick={() => props.select(props.index)}
        >
            <div className={styles.row}>
                {TELEMETRY_LIST_COLUMNS.map(column => {
                    const value = event[column] == null ? '' : String(event[column]);
                    return <div key={column} className={styles.cell} title={value}>{value}</div>;
                })}
            </div>
        </div>
    );
}

export interface TelemetryViewProps {
    /// What the recorder of this instance did, null without telemetry
    status: core.TelemetryStatus | null;
    /// The instances of the telemetry folder, the latest first
    instances: TelemetryInstance[];
    /// The events of the shown instance
    shown: TelemetryInstanceEvents | null;
    /// Why the folder or a segment didn't read
    error: string | null;
    /// Show the events of an instance
    showInstance: (instanceId: string) => void;
    onClose: () => void;
}

/// The events of an instance
export function TelemetryView(props: TelemetryViewProps) {
    const { status, instances, shown } = props;
    const events = React.useMemo(() => shown?.events ?? [], [shown]);
    const position = shown != null ? instances.findIndex(instance => instance.instanceId === shown.instanceId) : -1;
    const instance = position >= 0 ? instances[position] : null;

    // The event that the detail shows
    const [selected, setSelected] = React.useState<number>(-1);
    React.useEffect(() => setSelected(-1), [shown?.instanceId]);
    const record = selected >= 0 && selected < events.length ? events[selected] : null;
    const closeRef = React.useRef<HTMLButtonElement>(null);

    // The list fills the body and follows new events while it is at the bottom and no event is inspected
    const containerRef = React.useRef<HTMLDivElement>(null);
    const containerSize = useObservedSize(containerRef);
    const [listApi, setListApi] = useListCallbackRef(null);
    const getScrollElement = React.useCallback(() => listApi?.element ?? null, [listApi]);
    const followTail = React.useRef<boolean>(true);
    React.useEffect(() => {
        const element = listApi?.element;
        if (!element) return;
        const onScroll = () => {
            followTail.current = element.scrollTop + element.clientHeight >= element.scrollHeight - ROW_HEIGHT / 2;
        };
        element.addEventListener('scroll', onScroll, { passive: true });
        return () => element.removeEventListener('scroll', onScroll);
    }, [listApi]);
    React.useEffect(() => {
        if (listApi && followTail.current && selected < 0 && events.length > 0) {
            listApi.scrollToRow({ index: events.length - 1, align: 'end' });
        }
    }, [listApi, events.length, containerSize?.height, selected]);
    React.useEffect(() => {
        if (listApi && selected >= 0) listApi.scrollToRow({ index: selected, align: 'center' });
    }, [listApi, selected]);

    const rowProps = React.useMemo<TelemetryRowProps>(() => ({ events, selected, select: setSelected }), [events, selected]);

    let label = status == null ? 'This instance records no telemetry' : 'No events';
    if (instance != null) {
        label = instance.instanceId === status?.instanceId ? 'This instance' : `Started ${formatTime(instance.startedAt)}`;
        label += `, ${events.length} events, ${formatBytes(instance.size)}`;
        if (shown?.torn) label += ', the last append stopped halfway';
    }

    return (
        <>
            <InspectorOverlay
                title="Telemetry"
                status={(
                    <>
                        <div className={styles.instance}>{label}</div>
                        {props.error != null && <div className={styles.error} title={props.error}>{props.error}</div>}
                    </>
                )}
                actions={(
                    <>
                        <IconButton
                            variant={ButtonVariant.Invisible}
                            aria-label="Newer instance"
                            disabled={position <= 0}
                            onClick={() => props.showInstance(instances[position - 1].instanceId)}
                        >
                            <ChevronUpIcon />
                        </IconButton>
                        <IconButton
                            variant={ButtonVariant.Invisible}
                            aria-label="Older instance"
                            disabled={position < 0 || position >= instances.length - 1}
                            onClick={() => props.showInstance(instances[position + 1].instanceId)}
                        >
                            <ChevronDownIcon />
                        </IconButton>
                        <IconButton ref={closeRef} variant={ButtonVariant.Invisible} aria-label="Close" onClick={props.onClose}>
                            <XIcon />
                        </IconButton>
                    </>
                )}
                columns={(
                    <div className={styles.row}>
                        {TELEMETRY_LIST_COLUMNS.map(column => <div key={column} className={styles.cell}>{column}</div>)}
                    </div>
                )}
                columnsClassName={styles.list}
                bodyClassName={styles.list}
                bodyRef={containerRef}
            >
                {events.length === 0 ? (
                    <InspectorEmpty>No telemetry events written yet</InspectorEmpty>
                ) : (
                    <>
                        <List
                            listRef={setListApi}
                            style={{ width: containerSize?.width ?? 200, height: containerSize?.height ?? 100 }}
                            rowCount={events.length}
                            rowHeight={ROW_HEIGHT}
                            rowComponent={TelemetryRow}
                            rowProps={rowProps}
                        />
                        <VerticalScrollShadows getScrollElement={getScrollElement} refreshKey={events.length} />
                    </>
                )}
            </InspectorOverlay>
            <LogJsonModal
                record={record}
                recordName="event"
                recordIndex={selected}
                maxIndex={events.length - 1}
                anchorRef={containerRef}
                returnFocusRef={closeRef}
                align={AnchorAlignment.Start}
                side={AnchorSide.OutsideLeft}
                onClose={() => setSelected(-1)}
                onPrevious={() => setSelected(row => Math.max(row - 1, 0))}
                onNext={() => setSelected(row => Math.min(row + 1, events.length - 1))}
            />
        </>
    );
}

/// The telemetry tab of the internals overlay over the runtime and the telemetry folder
export function TelemetryTab(props: { onClose: () => void }) {
    const runtime = useRuntime();
    const [status, setStatus] = React.useState<core.TelemetryStatus | null>(() => runtime.telemetry.status());
    const [instances, setInstances] = React.useState<TelemetryInstance[]>([]);
    const [chosen, setChosen] = React.useState<string | null>(null);
    const [shown, setShown] = React.useState<TelemetryInstanceEvents | null>(null);
    const [error, setError] = React.useState<string | null>(null);

    // The status changes with every event, the tab reads it while it shows
    React.useEffect(() => {
        const timer = setInterval(() => setStatus(runtime.telemetry.status()), TELEMETRY_STATUS_POLL_MS);
        return () => clearInterval(timer);
    }, [runtime]);

    // The instances and the events of the shown one follow the appends of this instance. Without a choice the tab shows
    // this instance, or the latest one.
    const written = status?.flushedBytes ?? 0;
    const instanceId = status?.instanceId ?? null;
    React.useEffect(() => {
        let live = true;
        const read = async () => {
            try {
                const folder = await telemetryFolder();
                const listed = telemetryInstances(await listTelemetryFiles(folder));
                const instance = listed.find(entry => entry.instanceId === chosen)
                    ?? listed.find(entry => entry.instanceId === instanceId)
                    ?? listed[0]
                    ?? null;
                let next: TelemetryInstanceEvents | null = null;
                if (instance != null) {
                    next = { instanceId: instance.instanceId, events: [], torn: false };
                    for (const name of instance.segments) {
                        const segment = readTelemetryEvents(name, await readTelemetryFile(folder, name));
                        next.events.push(...segment.events);
                        next.torn ||= segment.torn;
                    }
                }
                if (!live) return;
                setInstances(listed);
                setShown(next);
                setError(null);
            } catch (e) {
                if (live) setError(stringifyError(e));
            }
        };
        void read();
        return () => { live = false; };
    }, [written, instanceId, chosen]);

    return <TelemetryView status={status} instances={instances} shown={shown} error={error} showInstance={setChosen} onClose={props.onClose} />;
}
