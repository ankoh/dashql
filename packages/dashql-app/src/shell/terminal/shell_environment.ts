import type { QueryExecutor } from '@akohn/dashql/platform/connections/query_execution_args';
import type { DashQLShellEnvironment } from './api.js';
import { SHELL_QUERY_METADATA } from './shell_result.js';

interface ShellEnvironmentOptions {
    /// The workbook of the shell, its queries name it in their metadata
    workbookId?: string;
    /// Run a statement with the text that the connection gets, e.g. with the scripts of the workbook that it reads
    planStatement?: <T>(query: string, run: (text: string) => Promise<T>) => Promise<T>;
    /// Called after a statement ran or failed, before its result shows and the prompt returns, e.g. to wait for the
    /// catalog of the connection
    afterStatement?: (query: string) => Promise<void>;
    /// The first rows of a result as an Arrow IPC stream, for the table of the terminal, see
    /// `DashQLShellEnvironment.previewResult`
    previewResult?: (queryId: number, limit: number) => Promise<Uint8Array>;
    /// Release the computation of a result that the shell did not pass on, see `DashQLShellEnvironment.releaseResult`
    releaseResult?: (queryId: number) => void;
}

/// The environment of a shell whose statements run with the query executor of a runtime on a connection. A statement
/// is a query of the history of the connection, the executor analyzes its result as the computation of the query and
/// tells the catalog loader about the relations it touched. The cancellation of the shell cancels the query.
export function createShellEnvironment(
    execute: QueryExecutor,
    connectionId: string,
    options: ShellEnvironmentOptions = {},
): DashQLShellEnvironment {
    const plan = options.planStatement ?? ((query, run) => run(query));
    return {
        previewResult: options.previewResult,
        releaseResult: options.releaseResult,
        executeQuery: (statement, signal, onProgress, onResult, onTiming) => plan(statement, async query => {
            signal?.throwIfAborted();
            const [queryId, execution] = execute(connectionId, {
                query,
                metadata: { ...SHELL_QUERY_METADATA, workbookId: options.workbookId },
                abortSignal: signal,
                analyzeResults: true,
                onLog: onProgress,
                onTiming,
            });
            let table;
            try {
                table = await execution;
            } finally {
                // A statement of many may have run, also when it failed
                await options.afterStatement?.(query);
            }
            // The result is analyzed now, it is reported also when the statement was cancelled meanwhile: the shell
            // releases it then
            if (table != null && table.numCols > 0) {
                onResult?.(queryId, table.numRows);
            } else if (table != null) {
                // A statement without columns has nothing to show, its computation is not needed
                options.releaseResult?.(queryId);
            }
            signal?.throwIfAborted();
        }),
    };
}
