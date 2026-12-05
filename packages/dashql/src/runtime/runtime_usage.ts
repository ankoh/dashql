// The commands of the usage events of the runtime, see docs/wip/usage_tracking.md
import type * as core from '../core/index.js';
import { stringifyError, type Logger } from '../platform/logger/logger.js';

const LOG_CTX = 'usage';

/// The commands of the recorder of the usage events over the module (`usage.rs` of the bindings). A runtime without
/// usage records nothing, and once it is destroyed the commands do nothing. Recording never fails the caller: an event
/// that the core refuses is logged.
export class UsageCommands {
    constructor(private readonly runtime: { readonly module: core.Runtime; readonly destroyed: boolean; readonly logger: Logger }) { }

    /// The module while the runtime lives, null once it is destroyed
    private get module(): core.Runtime | null {
        return this.runtime.destroyed ? null : this.runtime.module;
    }

    /// Begin the span of an event whose parts are events of their own, e.g. the setup of the app. Null without usage.
    beginSpan(input: core.UsageSpanInput = {}): core.UsageSpanRef | null {
        try {
            return this.module?.beginUsageSpan(input) ?? null;
        } catch (e) {
            this.runtime.logger.warn('A usage span did not begin', { error: stringifyError(e) }, LOG_CTX);
            return null;
        }
    }

    /// Record an event of the page
    record(event: core.UsageEventInput): void {
        try {
            this.module?.recordUsage(event);
        } catch (e) {
            this.runtime.logger.warn('A usage event was not recorded', { kind: event.kind, error: stringifyError(e) }, LOG_CTX);
        }
    }

    /// Append the pending events to the file of the instance, e.g. when the page is hidden
    async flush(): Promise<void> {
        await this.module?.flushUsage();
    }

    /// What the recorder did, read when shown. Null without usage.
    status(): core.UsageStatus | null {
        return this.module?.usageStatus() ?? null;
    }
}
