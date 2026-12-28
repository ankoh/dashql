import type * as core from '../core/index.js';

import { stringifyError } from '../platform/logger/logger.js';

/// The commands of the storage writer of the runtime (`packages/dashql-core-storage/src/storage`,
/// docs/design/dashql_runtime.md). The writer decides what to write and when: the keys and their chains, debouncing,
/// coalescing, blocking, flushing and the statistics. The workbooks and the connections of the runtime write through it.

/// The outcome of a write
export type StorageWriteResult =
    /// The task was executed (a task may still skip writing content that is already persisted)
    | { status: 'written' }
    /// A newer task with the same key replaced the task before it was executed
    | { status: 'superseded' }
    /// The task was discarded before it was executed
    | { status: 'cancelled' }
    /// The writer is stopped or the workbook is blocked, the task stays pending and is executed once the block ends
    | { status: 'deferred' }
    /// Executing the task failed
    | { status: 'failed'; error: unknown };

/// The outcome of a write of the runtime as the callers know it. A workbook whose files are not available, e.g. a
/// native folder that was moved or deleted, is named in the error.
export function writeResultOf(outcome: core.StorageWriteOutcome): StorageWriteResult {
    if (outcome.status !== 'failed') return { status: outcome.status };
    const error = outcome.unavailableWorkbook != null ? new Error(`workbook ${outcome.unavailableWorkbook} is not available: ${stringifyError(outcome.error)}`) : outcome.error;
    return { status: 'failed', error };
}

/// The commands of the storage writer of the runtime over the module (`StorageWriter` of
/// `packages/dashql-core-storage/src/storage`). Once the runtime is destroyed the commands do nothing: a flush has
/// nothing to wait for and the reads are empty.
export class StorageCommands {
    constructor(private readonly runtime: { readonly module: core.Runtime; readonly destroyed: boolean }) { }

    /// The module while the runtime lives, null once it is destroyed
    private get module(): core.Runtime | null {
        return this.runtime.destroyed ? null : this.runtime.module;
    }

    /// Run every pending write right away and wait until all writes ended. The writes of a blocked workbook stay pending,
    /// e.g. after one of its files changed outside the app. While the window closes (`closing`) its scripts are kept as
    /// recovery copies next to them.
    async flush(options: { closing?: boolean } = {}): Promise<void> {
        await this.module?.storage({ kind: 'flush', closing: options.closing ?? false });
    }

    /// Another tab takes over the app: the pending writes are written, then nothing is written any more, not even by a
    /// flush when the page hides
    async handOver(): Promise<void> {
        await this.module?.storage({ kind: 'handOver' });
    }

    /// Discard the writes of keys and their failures, e.g. a write that failed because its workbook folder is gone
    discardWrites(keys: string[]): void {
        this.module?.storageDiscardWrites(keys);
    }

    /// Write the pending writes of a workbook and wait for them, resolves whether every write reached the storage. A
    /// blocked workbook keeps its writes pending.
    async flushWorkbook(workbookId: string): Promise<boolean> {
        const module = this.module;
        return module != null && (await module.storage({ kind: 'flushWorkbook', workbookId })) === true;
    }

    /// Do the writes of a workbook wait, e.g. after one of its files changed outside the app?
    isWorkbookHeld(workbookId: string): boolean {
        return this.module?.isWorkbookHeld(workbookId) ?? false;
    }

    /// The statistics of the writes of a workbook by key, read when shown
    getStatistics(workbookId: string): core.StorageKeyStatistics[] {
        return this.module?.storageStatistics(workbookId) ?? [];
    }
}
