export enum LogLevel {
    Trace = 1,
    Debug = 2,
    Info = 3,
    Warn = 4,
    Error = 5,
}

export function getLogLevelName(level: LogLevel): string {
    switch (level) {
        case LogLevel.Trace: return "trace";
        case LogLevel.Debug: return "debug";
        case LogLevel.Info: return "info";
        case LogLevel.Warn: return "warn";
        case LogLevel.Error: return "error";
    }
}

/// Trace information for a log record
export interface TraceInfo {
    /// The trace ID
    traceId: number;
    /// The span ID
    spanId: number;
}

/// The value of a key of a log record: text, or a list of texts, e.g. the files that a command changed
export type LogValue = string | readonly string[] | null | undefined;
/// The keys and values of a log record
export type LogKeyValues = Record<string, LogValue>;

/// A log record
export interface LogRecord {
    /// The timestamp
    timestamp: number;
    /// The log level
    level: LogLevel;
    /// The target
    target: string;
    /// The message
    message: string;
    /// Context information (if present)
    context: string | null;
    /// Tracing information (if present)
    tracing: TraceInfo | null;
    /// The log details
    keyValues: LogKeyValues;
}

type LogObserver = (buffer: LogBuffer) => void;
type LogRecordObserver = (record: LogRecord) => void;

export class LogBuffer {
    /// Internal version counter
    protected version_: number;
    /// The entries
    protected entries: LogRecord[];
    /// The log observers
    protected logObservers: Set<LogObserver>;
    /// The trace record observers (map from trace ID to set of observers)
    protected traceObservers: Map<number, Set<LogRecordObserver>>;
    /// The minimum log level
    protected minLogLevel: LogLevel;

    constructor() {
        this.version_ = 1;
        this.entries = [];
        this.logObservers = new Set();
        this.traceObservers = new Map();
        this.minLogLevel = LogLevel.Info;
    }

    /// Get the current version
    public get version(): number { return this.version_; }
    /// Get the total amount of log entries
    public get length(): number { return this.entries.length; }
    /// Get the observers
    public get observers(): Set<LogObserver> { return this.logObservers; }

    /// Set the minimum log level
    public setMinLogLevel(level: LogLevel) {
        this.minLogLevel = level;
    }

    /// Get the minimum log level
    public getMinLogLevel(): LogLevel {
        return this.minLogLevel;
    }

    /// Subscribe to log events
    public subscribe(observer: LogObserver, callWhenRegistering: boolean = false) {
        this.logObservers.add(observer);
        if (callWhenRegistering) {
            observer(this);
        }
    }

    /// Subscribe to trace log events for a specific trace ID
    public subscribeTrace(traceId: number, observer: LogRecordObserver) {
        let observers = this.traceObservers.get(traceId);
        if (!observers) {
            observers = new Set();
            this.traceObservers.set(traceId, observers);
        }
        observers.add(observer);
    }

    /// Unsubscribe from trace log events
    public unsubscribeTrace(traceId: number, observer: LogRecordObserver) {
        const observers = this.traceObservers.get(traceId);
        if (observers) {
            observers.delete(observer);
            if (observers.size === 0) {
                this.traceObservers.delete(traceId);
            }
        }
    }

    /// Push an entry
    public push(entry: LogRecord) {
        // Ignore the entry
        if (entry.level < this.minLogLevel) {
            return;
        }

        this.entries.push(entry);
        // Bump the version
        this.version_ += 1;
        // Notify all observers
        for (const observer of this.logObservers) {
            observer(this);
        }
        // Notify trace observers for this specific trace ID
        if (entry.tracing) {
            const observers = this.traceObservers.get(entry.tracing.traceId);
            if (observers) {
                for (const observer of observers) {
                    observer(entry);
                }
            }
        }
    }

    /// Get at position
    public at(index: number): LogRecord | null {
        return this.entries[index] ?? null;
    }

    /// Collect all log records for a specific trace ID
    public collectTraceLogs(traceId: number): LogRecord[] {
        return this.entries.filter(entry => entry.tracing?.traceId === traceId);
    }
}
