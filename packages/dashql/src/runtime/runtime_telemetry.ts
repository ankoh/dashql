// The commands of the telemetry events of the runtime, see docs/wip/telemetry.md
import type * as core from '../core/index.js';
import { stringifyError, type Logger } from '../platform/logger/logger.js';

const LOG_CTX = 'telemetry';

/// The commands of the recorder of the telemetry events over the module (`telemetry.rs` of the bindings). A runtime without
/// telemetry records nothing, and once it is destroyed the commands do nothing. Recording never fails the caller: an event
/// that the core refuses is logged.
export class TelemetryCommands {
    constructor(private readonly runtime: { readonly module: core.Runtime; readonly destroyed: boolean; readonly logger: Logger }) { }

    /// The module while the runtime lives, null once it is destroyed
    private get module(): core.Runtime | null {
        return this.runtime.destroyed ? null : this.runtime.module;
    }

    /// Begin the span of an event whose parts are events of their own, e.g. the setup of the app. Null without telemetry.
    beginSpan(input: core.TelemetrySpanInput = {}): core.TelemetrySpanRef | null {
        try {
            return this.module?.beginTelemetrySpan(input) ?? null;
        } catch (e) {
            this.runtime.logger.warn('A telemetry span did not begin', { error: stringifyError(e) }, LOG_CTX);
            return null;
        }
    }

    /// Record an event of the page
    record(event: core.TelemetryEventInput): void {
        try {
            this.module?.recordTelemetry(event);
        } catch (e) {
            this.runtime.logger.warn('A telemetry event was not recorded', { kind: event.kind, error: stringifyError(e) }, LOG_CTX);
        }
    }

    /// Append the pending events to the file of the instance, e.g. when the page is hidden
    async flush(): Promise<void> {
        await this.module?.flushTelemetry();
    }

    /// What the recorder did, read when shown. Null without telemetry.
    status(): core.TelemetryStatus | null {
        return this.module?.telemetryStatus() ?? null;
    }
}
