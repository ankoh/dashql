import { LogBuffer, LogLevel, LogRecord, TraceInfo, type LogKeyValues, type LogValue } from "./log_buffer.js";
import { injectTraceContext, TraceContext, TRACE_ID_KEY, SPAN_ID_KEY } from "./trace_context.js";

export function stringifyError(e: unknown): string {
    if (e instanceof Error) {
        return e.message;
    }
    if (e && typeof e === 'object') {
        try {
            const message = (e as { message?: unknown }).message;
            if (typeof message === 'string' && message.length > 0) return message;
        } catch {
            // Fall through when an exotic object's message getter throws.
        }
        try {
            return JSON.stringify(e);
        } catch {
            return Object.prototype.toString.call(e);
        }
    }
    return String(e);
}

const CONTEXT_KEY = "context";

/// Helper to parse string to number safely
function parseNumberOrUndefined(value: LogValue): number | undefined {
    if (typeof value !== 'string') return undefined;
    const parsed = parseInt(value, 10);
    return isNaN(parsed) ? undefined : parsed;
}

/// Helper to extract context and trace fields from keyValues
function extractContextAndTraceFields(keyValues: LogKeyValues): {
    context: string | null;
    tracing: TraceInfo | null;
    filteredKeyValues: LogKeyValues;
} {
    const context = typeof keyValues[CONTEXT_KEY] === 'string' ? keyValues[CONTEXT_KEY] : null;
    const traceId = parseNumberOrUndefined(keyValues[TRACE_ID_KEY]);
    const spanId = parseNumberOrUndefined(keyValues[SPAN_ID_KEY]);

    // Create trace info if we have at least traceId and spanId
    const tracing: TraceInfo | null = (traceId !== undefined && spanId !== undefined) ? { traceId, spanId } : null;

    // Create a new object without context and trace fields
    const filteredKeyValues: LogKeyValues = {};
    for (const [key, value] of Object.entries(keyValues)) {
        if (key !== CONTEXT_KEY && key !== TRACE_ID_KEY && key !== SPAN_ID_KEY) {
            filteredKeyValues[key] = value;
        }
    }

    return { context, tracing, filteredKeyValues };
}

/// Structural logger interface satisfied by both Logger and TracedLogger.
/// Functions that just emit logs (and don't touch the buffer)
/// should accept this type so either a raw or traced logger can be passed in.
export interface LoggerLike {
    trace(message: string, keyValues: LogKeyValues, target?: string): void;
    debug(message: string, keyValues: LogKeyValues, target?: string): void;
    info(message: string, keyValues: LogKeyValues, target?: string): void;
    warn(message: string, keyValues: LogKeyValues, target?: string): void;
    error(message: string, keyValues: LogKeyValues, target?: string): void;
    exception(error: unknown): void;
}

/// The message of an error with its data: what Trino says, or the message with the status of a failed request
export function describeErrorData(message: string, data: Readonly<Record<string, unknown>>): string {
    const text = (value: unknown) => typeof value === 'string' && value.length > 0 ? value : null;
    const [errorMessage, status, statusMessage] = [text(data.errorMessage), text(data.status), text(data.message)];
    if (errorMessage) return errorMessage;
    return status ? `${message} (${status}${statusMessage ? ` ${statusMessage}` : ''})` : message;
}

export class LoggableException extends Error {
    /// The keyValues
    keyValues: LogKeyValues;
    /// The target
    target?: string;

    constructor(message: string, keyValues: LogKeyValues = {}, target?: string) {
        super(message);
        this.keyValues = keyValues;
        this.target = target;
    }
}

function buildRecord(level: LogLevel, message: string, target: string | undefined, keyValues: LogKeyValues): LogRecord {
    const { context, tracing, filteredKeyValues } = extractContextAndTraceFields(keyValues);
    return {
        timestamp: Date.now(),
        level,
        target: target ?? "pwa:unknown",
        message,
        context,
        tracing,
        keyValues: filteredKeyValues,
    };
}

/// A platform logger
export abstract class Logger {
    /// The log buffer
    public readonly buffer = new LogBuffer();

    /// Push a log record
    public abstract push(entry: LogRecord): void;

    /// Bind a trace context and return a logger that tags every record with it
    public withTrace(ctx: TraceContext): TracedLogger {
        return new TracedLogger(this, ctx);
    }

    /// Log a trace message
    public trace(message: string, keyValues: LogKeyValues, target?: string): void {
        this.push(buildRecord(LogLevel.Trace, message, target, keyValues));
    }
    /// Log an debug message
    public debug(message: string, keyValues: LogKeyValues, target?: string): void {
        this.push(buildRecord(LogLevel.Debug, message, target, keyValues));
    }
    /// Log an info message
    public info(message: string, keyValues: LogKeyValues, target?: string): void {
        this.push(buildRecord(LogLevel.Info, message, target, keyValues));
    }
    /// Log a warning message
    public warn(message: string, keyValues: LogKeyValues, target?: string): void {
        this.push(buildRecord(LogLevel.Warn, message, target, keyValues));
    }
    /// Log an error message
    public error(message: string, keyValues: LogKeyValues, target?: string): void {
        this.push(buildRecord(LogLevel.Error, message, target, keyValues));
    }
    /// Log an exception
    public exception(error: unknown) {
        if (error instanceof LoggableException) {
            this.error(error.message, error.keyValues, error.target);
        } else {
            this.error(stringifyError(error), {});
        }
    }
}

/// A logger that keeps its records in its buffer, e.g. the one of a page that shows its log
export class BufferLogger extends Logger {
    public push(entry: LogRecord): void {
        this.buffer.push(entry);
    }
}

/// A logger view that tags every record with a fixed trace context
export class TracedLogger {
    constructor(
        private readonly base: Logger,
        public readonly context: TraceContext,
    ) { }

    /// The underlying unwrapped logger (for callees that don't carry a trace)
    public get logger(): Logger { return this.base; }
    /// Access the log buffer
    public get buffer() { return this.base.buffer; }

    /// Bind a different trace context
    public withTrace(ctx: TraceContext): TracedLogger {
        return new TracedLogger(this.base, ctx);
    }

    private tag(keyValues: LogKeyValues): LogKeyValues {
        const tagged = { ...keyValues };
        injectTraceContext(tagged, this.context);
        return tagged;
    }

    public trace(message: string, keyValues: LogKeyValues, target?: string): void {
        this.base.trace(message, this.tag(keyValues), target);
    }
    public debug(message: string, keyValues: LogKeyValues, target?: string): void {
        this.base.debug(message, this.tag(keyValues), target);
    }
    public info(message: string, keyValues: LogKeyValues, target?: string): void {
        this.base.info(message, this.tag(keyValues), target);
    }
    public warn(message: string, keyValues: LogKeyValues, target?: string): void {
        this.base.warn(message, this.tag(keyValues), target);
    }
    public error(message: string, keyValues: LogKeyValues, target?: string): void {
        this.base.error(message, this.tag(keyValues), target);
    }
    public exception(error: unknown) {
        if (error instanceof LoggableException) {
            this.error(error.message, error.keyValues, error.target);
        } else {
            this.error(stringifyError(error), {});
        }
    }
}
