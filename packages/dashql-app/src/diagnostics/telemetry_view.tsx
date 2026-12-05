// The telemetry events of the app in the internals overlay, see docs/wip/telemetry.md: what this instance recorded,
// the segments of the instances in the telemetry folder and the events of a segment
import * as React from 'react';
import * as arrow from 'apache-arrow';
import type * as core from '@akohn/dashql';

import { ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { GraphIcon, XIcon } from '@akohn/dashql-react/components/symbol_icon';
import { formatBytes, formatMilliseconds } from '@akohn/dashql-react/format/format';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { listTelemetryFiles, readTelemetryFile, telemetryFolder, type TelemetryFileEntry } from '@akohn/dashql/platform/telemetry/telemetry_folder';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import * as styles from './telemetry_view.module.css';

/// How often the tab reads the status of the recorder while it shows it
export const TELEMETRY_STATUS_POLL_MS = 1000;

/// An event of a telemetry file as the tab shows it
export interface TelemetryEventRow {
    index: number;
    /// When it began, milliseconds since the epoch
    timestamp: number;
    kind: string;
    /// Seconds
    elapsed: number;
    outcome: string | null;
    errorCode: string | null;
    /// The hex of the span and of its parent
    span: string;
    parent: string | null;
    workbookId: string | null;
    attributes: string | null;
}

/// The events of a segment
export interface TelemetryFileEvents {
    /// The name of the segment
    name: string;
    events: TelemetryEventRow[];
    /// Did the file end with an append that stopped halfway?
    torn: boolean;
}

function hex(bytes: Uint8Array | null): string | null {
    return bytes == null ? null : [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function uuid(bytes: Uint8Array | null): string | null {
    const text = hex(bytes);
    return text == null ? null : `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
}

/// The events of the bytes of a segment, the batches up to an append that stopped halfway
export function readTelemetryEvents(name: string, bytes: Uint8Array): TelemetryFileEvents {
    const events: TelemetryEventRow[] = [];
    let torn = false;
    try {
        for (const batch of arrow.RecordBatchReader.from(bytes)) {
            for (const row of batch) {
                const value = row.toJSON() as Record<string, unknown>;
                events.push({
                    index: Number(value.event_index),
                    timestamp: Number(value.event_timestamp),
                    kind: String(value.kind),
                    elapsed: Number(value.elapsed),
                    outcome: (value.outcome as string | null) ?? null,
                    errorCode: (value.error_code as string | null) ?? null,
                    span: hex(value.span_id as Uint8Array) ?? '',
                    parent: hex((value.parent_span_id as Uint8Array | null) ?? null),
                    workbookId: uuid((value.workbook_id as Uint8Array | null) ?? null),
                    attributes: (value.attributes as string | null) ?? null,
                });
            }
        }
    } catch {
        torn = bytes.byteLength > 0;
    }
    return { name, events, torn };
}

function formatTime(ms: number | null): string {
    return ms == null ? '' : new Date(ms).toLocaleString();
}

interface TelemetryViewProps {
    /// What the recorder of this instance did, null without telemetry
    status: core.TelemetryStatus | null;
    /// The segments of the telemetry folder, the latest instance and segment first
    files: TelemetryFileEntry[];
    /// The events of the chosen segment
    events: TelemetryFileEvents | null;
    /// Why the folder or a segment didn't read
    error: string | null;
    /// Choose a segment by its name
    select: (name: string) => void;
    onClose: () => void;
}

/// The status of the recorder, the segments of the telemetry folder and the events of a segment
export function TelemetryView(props: TelemetryViewProps) {
    const { status, files, events } = props;
    return (
        <div className={styles.overlay}>
            <div className={styles.header_container}>
                <div className={styles.header_left_container}>
                    <GraphIcon size={16} />
                    <div className={styles.title}>Telemetry</div>
                </div>
                <div className={styles.header_right_container}>
                    <IconButton variant={ButtonVariant.Invisible} aria-label="close-overlay" onClick={props.onClose}>
                        <XIcon />
                    </IconButton>
                </div>
            </div>
            <div className={styles.body}>
                {status == null ? (
                    <div className={styles.note}>This instance records no telemetry.</div>
                ) : (
                    <dl className={styles.status} aria-label="Telemetry status">
                        <dt>Client</dt><dd>{status.clientId}</dd>
                        <dt>Instance</dt><dd>{status.instanceId}</dd>
                        <dt>Events</dt><dd>{status.recorded} recorded, {status.pending} pending, {status.flushed} written</dd>
                        <dt>Written</dt><dd>{formatBytes(status.flushedBytes)} in {status.flushes} appends, now to segment {status.segment}</dd>
                        <dt>Last append</dt><dd>{formatTime(status.lastAppendAt)}</dd>
                        {status.droppedAttributes > 0 && <><dt>Dropped attributes</dt><dd>{status.droppedAttributes}</dd></>}
                        {status.failedAppends > 0 && <><dt>Failed appends</dt><dd>{status.failedAppends}: {status.lastError}</dd></>}
                    </dl>
                )}
                {props.error != null && <div className={styles.error}>{props.error}</div>}
                <div className={styles.section_title}>Instances</div>
                <table className={styles.table} aria-label="Telemetry files">
                    <thead>
                        <tr><th>Instance</th><th>Segment</th><th>Started</th><th>Size</th></tr>
                    </thead>
                    <tbody>
                        {files.map(file => (
                            <tr
                                key={file.name}
                                className={file.name === events?.name ? styles.selected : undefined}
                                onClick={() => props.select(file.name)}
                            >
                                <td className={styles.mono}>
                                    {file.instanceId}{file.instanceId === status?.instanceId ? ' (this)' : ''}
                                </td>
                                <td>{file.segment}</td>
                                <td>{formatTime(file.startedAt)}</td>
                                <td>{formatBytes(file.size)}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
                {events != null && (
                    <>
                        <div className={styles.section_title}>
                            Events of {events.name}{events.torn ? ', the last append stopped halfway' : ''}
                        </div>
                        <table className={styles.table} aria-label="Telemetry events">
                            <thead>
                                <tr><th>#</th><th>Began</th><th>Kind</th><th>Elapsed</th><th>Outcome</th><th>Span</th><th>Parent</th><th>Attributes</th></tr>
                            </thead>
                            <tbody>
                                {events.events.map(event => (
                                    <tr key={event.index}>
                                        <td>{event.index}</td>
                                        <td>{formatTime(event.timestamp)}</td>
                                        <td>{event.kind}</td>
                                        <td>{event.elapsed > 0 ? formatMilliseconds(event.elapsed * 1000) : ''}</td>
                                        <td>{event.outcome ?? ''}{event.errorCode != null ? ` (${event.errorCode})` : ''}</td>
                                        <td className={styles.mono}>{event.span}</td>
                                        <td className={styles.mono}>{event.parent ?? ''}</td>
                                        <td className={styles.mono}>{event.attributes ?? ''}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </>
                )}
            </div>
        </div>
    );
}

/// The telemetry tab of the internals overlay over the runtime and the telemetry folder
export function TelemetryTab(props: { onClose: () => void }) {
    const runtime = useRuntime();
    const [status, setStatus] = React.useState<core.TelemetryStatus | null>(() => runtime.telemetry.status());
    const [files, setFiles] = React.useState<TelemetryFileEntry[]>([]);
    const [selected, setSelected] = React.useState<string | null>(null);
    const [events, setEvents] = React.useState<TelemetryFileEvents | null>(null);
    const [error, setError] = React.useState<string | null>(null);

    // The status changes with every event, the tab reads it while it shows
    React.useEffect(() => {
        const timer = setInterval(() => setStatus(runtime.telemetry.status()), TELEMETRY_STATUS_POLL_MS);
        return () => clearInterval(timer);
    }, [runtime]);

    // The segments and the events of the chosen one follow the appends of this instance. Without a choice the tab shows
    // the latest segment of this instance, or of the latest instance.
    const written = status?.flushedBytes ?? 0;
    const instanceId = status?.instanceId ?? null;
    React.useEffect(() => {
        let live = true;
        const read = async () => {
            try {
                const folder = await telemetryFolder();
                const listed = await listTelemetryFiles(folder);
                const name = (selected != null && listed.some(file => file.name === selected) ? selected : null)
                    ?? listed.find(file => file.instanceId === instanceId)?.name
                    ?? listed[0]?.name
                    ?? null;
                const read = name != null ? readTelemetryEvents(name, await readTelemetryFile(folder, name)) : null;
                if (!live) return;
                setFiles(listed);
                setEvents(read);
                setError(null);
            } catch (e) {
                if (live) setError(stringifyError(e));
            }
        };
        void read();
        return () => { live = false; };
    }, [written, instanceId, selected]);

    return <TelemetryView status={status} files={files} events={events} error={error} select={setSelected} onClose={props.onClose} />;
}
