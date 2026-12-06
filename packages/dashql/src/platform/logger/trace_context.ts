import type { LogKeyValues } from "./log_buffer.js";

export const TRACE_ID_KEY = "trace_id";
export const SPAN_ID_KEY = "span_id";

export interface TraceContext {
    traceId: number;
    spanId: number;
}

let traceCounter = 0;
let spanCounter = 0;

export function nextTraceId(): number {
    return ++traceCounter;
}

export function nextSpanId(): number {
    return ++spanCounter;
}

export function createTrace(traceId?: number): TraceContext {
    return {
        traceId: traceId ?? nextTraceId(),
        spanId: nextSpanId(),
    };
}

export function injectTraceContext(
    keyValues: LogKeyValues,
    ctx: TraceContext,
): void {
    keyValues[TRACE_ID_KEY] = ctx.traceId.toString();
    keyValues[SPAN_ID_KEY] = ctx.spanId.toString();
}
