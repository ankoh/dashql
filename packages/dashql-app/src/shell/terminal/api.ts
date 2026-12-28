import { DashQL, DashQLCatalog, type DashQLScriptSession, type Shell } from '@akohn/dashql';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';

export interface DashQLShellEnvironment {
    /// Execute a query, the environment keeps the result. A result with columns is reported through `onResult`.
    executeQuery(
        query: string,
        signal?: AbortSignal,
        onProgress?: (message: string) => void,
        onResult?: (queryId: number, rowCount: number) => void,
        onTiming?: (elapsedMs: number) => void,
    ): Promise<void>;
    /// The first rows of a result that `executeQuery` reported, at most `limit`, as an Arrow IPC stream. A shell whose
    /// environment has none shows every result in the overlay.
    previewResult?(queryId: number, limit: number): Promise<Uint8Array>;
    /// Release a result that `executeQuery` reported and the shell did not pass on, e.g. of a statement that was
    /// cancelled before the shell showed its result
    releaseResult?(queryId: number): void;
}

/// Where a shell shows the results of its queries: in the result overlay of the page, or as a table in its output
export type DashQLShellOutput = 'overlay' | 'table';

/// Reports a result with columns, `inFeed` if the shell shows it as a table and the overlay stays closed
export type DashQLShellResultCallback = (queryId: number, rowCount: number, inFeed: boolean) => void;

export interface DashQLShellCommandContext {
    readonly signal?: AbortSignal;
    readonly onProgress?: (message: string) => void;
}

export type DashQLShellCommandFunction = (
    args: readonly string[],
    context: DashQLShellCommandContext,
) => string | void | Promise<string | void>;

export type DashQLShellCommand = readonly [
    name: string,
    description: string,
    execute: DashQLShellCommandFunction,
];

interface DashQLShellSettings {
    timer: boolean;
    output: DashQLShellOutput;
}

export interface DashQLShellOptions {
    /// The core the shell runs on
    core: DashQL;
    /// The catalog of the shell, it stays with the caller. Without one the shell has a catalog of its own.
    catalog?: DashQLCatalog;
    environment: DashQLShellEnvironment;
    commands?: readonly DashQLShellCommand[];
    /// The width of the tables of results in characters
    columns?: number;
}

/// The kind of a record of the output of the shell
export enum DashQLShellRecordKind {
    /// The output of a command
    TEXT = 0,
    /// A status line, e.g. `Query completed (3 rows)`
    STATUS = 1,
    /// A table of the first rows of a result, drawn with box characters
    TABLE = 2,
    /// The error of a query or a command
    ERROR = 3,
    /// The records before it go, e.g. after `.clear`
    CLEAR = 4,
}

/// A record of the output of the shell
export interface DashQLShellRecord {
    kind: DashQLShellRecordKind;
    /// The text without a trailing line break, lines end with `\n`
    text: string;
}

/// What a prompt is
export interface DashQLShellPromptInfo {
    /// Is the prompt a dot command? It gets no SQL assistance.
    isCommand: boolean;
    /// Does Enter submit the prompt?
    isComplete: boolean;
}

/// The completion of the name of a dot command
export interface DashQLShellCommandCompletion {
    /// The prompt with the completed name
    text: string;
    /// The matching commands with their dots, if more than one matches
    candidates: string[];
}

/// The status line of a statement without columns
const NO_RESULTS_MESSAGE = 'No results';
/// The rows of a result that the shell shows as a table at most
export const SHELL_PREVIEW_ROW_LIMIT = 100;

/// The status line of a result
export function formatQueryCompletion(rowCount: number): string {
    return `Query completed (${rowCount} ${rowCount === 1 ? 'row' : 'rows'})`;
}

/// The status line below the table of the first rows of a result, `hint` says how to see all of them
export function formatPreviewCompletion(rowCount: number, limit: number, hint: string | null): string {
    if (rowCount <= limit) return formatQueryCompletion(rowCount);
    return `Query completed (${rowCount} rows, the first ${limit} shown${hint == null ? '' : `, ${hint}`})`;
}

/// A record of the output, its text with line breaks as `\n` and without trailing ones
function outputRecord(kind: DashQLShellRecordKind, text: string): DashQLShellRecord {
    return { kind, text: text.replace(/\r\n?/g, '\n').replace(/\n+$/, '') };
}

export class DashQLShell {
    private shell: Shell | null;
    /// Aborts the prompt that runs, null while none does
    private activeExecution: AbortController | null = null;
    private readonly commands: Map<string, DashQLShellCommand>;
    private readonly settings: DashQLShellSettings;
    /// The script session of the prompt on the catalog of the shell, the SQL assistance of the prompt. It is no script
    /// of a workbook and goes with the shell.
    public readonly promptSession: DashQLScriptSession;

    private constructor(
        public readonly core: DashQL,
        public readonly catalog: DashQLCatalog,
        private readonly ownsCatalog: boolean,
        private readonly environment: DashQLShellEnvironment,
        columns: number,
        commands: Map<string, DashQLShellCommand>,
        settings: DashQLShellSettings,
    ) {
        this.commands = commands;
        this.settings = settings;
        this.shell = new core.bindings.Shell(catalog.ptr.assertNotNull(), columns);
        if (!this.shell.setCommands(Array.from(commands.keys()).join('\n'))) {
            this.shell.free();
            this.shell = null;
            throw new Error('failed to configure shell commands');
        }
        this.promptSession = core.createScriptSession(catalog);
    }

    static async create(options: DashQLShellOptions): Promise<DashQLShell> {
        const settings: DashQLShellSettings = { timer: false, output: 'overlay' };
        const commands = createShellCommands(options.commands ?? [], settings, options.environment.previewResult != null);
        const core = options.core;
        const catalog = options.catalog ?? core.createCatalog();
        return new DashQLShell(
            core,
            catalog,
            options.catalog == null,
            options.environment,
            options.columns ?? 100,
            commands,
            settings,
        );
    }

    /// The width of the tables of results in characters
    resize(columns: number): void {
        this.alive().resize(columns);
    }

    /// What a prompt is: a dot command, and whether Enter submits it
    promptInfo(text: string): DashQLShellPromptInfo {
        const info = this.alive().promptInfo(text);
        try {
            return { isCommand: info.isCommand, isComplete: info.isComplete };
        } finally {
            info.free();
        }
    }

    /// Complete the name of the dot command of a prompt
    completeCommand(text: string): DashQLShellCommandCompletion {
        const completion = this.alive().completeCommand(text);
        try {
            return { text: completion.text, candidates: completion.candidates };
        } finally {
            completion.free();
        }
    }

    /// The previous entry of the history for the prompt, null at the oldest entry
    historyPrevious(text: string): string | null {
        return this.alive().historyPrevious(text) ?? null;
    }

    /// The next entry of the history for the prompt, the draft after the newest one, null if the prompt shows no entry
    historyNext(text: string): string | null {
        return this.alive().historyNext(text) ?? null;
    }

    exportHistory(): Uint8Array {
        return this.alive().exportHistory();
    }

    importHistory(data: Uint8Array): void {
        if (!this.alive().importHistory(data)) throw new Error('failed to import shell history');
    }

    /// Run a prompt as a dot command or a query, the history remembers it. Resolves with the records of its output.
    async submit(
        prompt: string,
        signal?: AbortSignal,
        onProgress?: (message: string) => void,
        onResult?: DashQLShellResultCallback,
    ): Promise<DashQLShellRecord[]> {
        // A destroyed shell runs nothing
        const shell = this.alive();
        if (this.activeExecution != null) throw new Error('the shell already has an active operation');
        const execution = new AbortController();
        this.activeExecution = execution;
        const abortExecution = () => execution.abort();
        signal?.addEventListener('abort', abortExecution, { once: true });
        try {
            const submitted = shell.submit(prompt);
            const { isCommand, text } = submitted;
            submitted.free();
            // An abort doesn't wait for the query or the command
            const cancelled = new Promise<DashQLShellRecord[]>(resolve => {
                execution.signal.addEventListener('abort', () => resolve([outputRecord(DashQLShellRecordKind.STATUS, 'Cancelled')]), { once: true });
            });
            // The milliseconds until the results of the query arrived
            const resultTimings: number[] = [];
            const onTiming = this.settings.timer ? (elapsedMs: number) => { resultTimings.push(elapsedMs); } : undefined;
            const output = isCommand
                ? this.runCommand(text, execution.signal, onProgress)
                : this.runQuery(text, execution.signal, onProgress, onResult, onTiming);
            const records = await Promise.race([cancelled, output.catch((error: unknown) => {
                const record = outputRecord(DashQLShellRecordKind.ERROR, stringifyError(error));
                return [record.text.length > 0 ? record : { ...record, text: 'query failed' }];
            })]);
            if (this.shell == null) throw new Error('DashQL shell was destroyed');
            if (resultTimings.length === 0) return records;
            const resultsMs = resultTimings.reduce((sum, elapsedMs) => sum + elapsedMs, 0);
            return [...records, outputRecord(DashQLShellRecordKind.STATUS, `Results: ${formatElapsed(resultsMs)}`)];
        } finally {
            signal?.removeEventListener('abort', abortExecution);
            this.activeExecution = null;
        }
    }

    /// Run a query, resolves with the records of its result
    private async runQuery(
        query: string,
        signal: AbortSignal,
        onProgress?: (message: string) => void,
        onResult?: DashQLShellResultCallback,
        onTiming?: (elapsedMs: number) => void,
    ): Promise<DashQLShellRecord[]> {
        let result = null as { queryId: number; rowCount: number } | null;
        let passedOn = false;
        try {
            await this.environment.executeQuery(
                query,
                signal,
                onProgress,
                (queryId, rowCount) => { result = { queryId, rowCount }; },
                onTiming,
            );
            return await this.showResult(result, signal, (queryId, rowCount, inFeed) => {
                passedOn = onResult != null;
                onResult?.(queryId, rowCount, inFeed);
            });
        } finally {
            // A cancelled statement passes on no result, its result would stay with the environment
            if (result != null && !passedOn) this.environment.releaseResult?.(result.queryId);
        }
    }

    /// The records of a result: a status line, or with the output `table` the first rows as a table and a status line
    /// below it. A result whose rows can't be read shows in the overlay, its status line says why. The result of a
    /// cancelled statement is not passed on.
    private async showResult(
        result: { queryId: number; rowCount: number } | null,
        signal: AbortSignal,
        onResult: DashQLShellResultCallback,
    ): Promise<DashQLShellRecord[]> {
        if (result == null) return [outputRecord(DashQLShellRecordKind.STATUS, NO_RESULTS_MESSAGE)];
        const { queryId, rowCount } = result;
        let status = formatQueryCompletion(rowCount);
        if (this.settings.output === 'table' && this.environment.previewResult != null) {
            let rows: Uint8Array | null = null;
            try {
                rows = await this.environment.previewResult(queryId, SHELL_PREVIEW_ROW_LIMIT);
            } catch (error) {
                status = `${status}, no table in the shell: ${stringifyError(error)}`;
            }
            signal.throwIfAborted();
            if (rows != null) {
                onResult(queryId, rowCount, true);
                const hint = this.commands.has('last') ? '.last shows all' : null;
                return [
                    outputRecord(DashQLShellRecordKind.TABLE, this.alive().renderTable(rows)),
                    outputRecord(DashQLShellRecordKind.STATUS, formatPreviewCompletion(rowCount, SHELL_PREVIEW_ROW_LIMIT, hint)),
                ];
            }
        }
        onResult(queryId, rowCount, false);
        return [outputRecord(DashQLShellRecordKind.STATUS, status)];
    }

    /// Run a dot command, resolves with the records of its output
    private async runCommand(
        input: string,
        signal: AbortSignal,
        onProgress?: (message: string) => void,
    ): Promise<DashQLShellRecord[]> {
        const [name, ...args] = input.trim().substring(1).split(/\s+/);
        const command = this.commands.get(name.toLowerCase());
        if (command == null) throw new Error(`unknown command: .${name}`);
        const output = outputRecord(DashQLShellRecordKind.TEXT, await command[2](args, { signal, onProgress }) ?? '');
        const records = output.text.length > 0 ? [output] : [];
        return name.toLowerCase() === 'clear' ? [outputRecord(DashQLShellRecordKind.CLEAR, ''), ...records] : records;
    }

    destroy(): void {
        if (this.shell != null) {
            this.activeExecution?.abort();
            this.promptSession.destroy();
            this.shell.free();
            this.shell = null;
            if (this.ownsCatalog) this.catalog.destroy();
        }
    }

    private alive(): Shell {
        if (this.shell == null) {
            throw new Error('DashQL shell has been destroyed');
        }
        return this.shell;
    }
}

function createShellCommands(
    extensions: readonly DashQLShellCommand[],
    settings: DashQLShellSettings,
    previewsResults: boolean,
): Map<string, DashQLShellCommand> {
    const commands = new Map<string, DashQLShellCommand>();
    const register = (command: DashQLShellCommand) => {
        const name = command[0].toLowerCase();
        if (!/^[a-z][a-z0-9_-]*$/.test(name)) throw new Error(`invalid shell command name: ${command[0]}`);
        if (commands.has(name)) throw new Error(`duplicate shell command: .${name}`);
        commands.set(name, [name, command[1], command[2]]);
    };
    register(['clear', 'Clear the output of the shell', () => undefined]);
    register([
        'timer',
        'Set query timer: on or off',
        args => {
            if (args.length > 1 || (args.length === 1 && !['on', 'off'].includes(args[0]))) {
                throw new Error('usage: .timer [on|off]');
            }
            if (args.length === 1) settings.timer = args[0] === 'on';
            return `Timer: ${settings.timer ? 'on' : 'off'}`;
        },
    ]);
    if (previewsResults) {
        register([
            'output',
            'Show query results in the overlay or as a table in the shell',
            args => {
                if (args.length > 1 || (args.length === 1 && !['overlay', 'table'].includes(args[0]))) {
                    throw new Error('usage: .output [overlay|table]');
                }
                if (args.length === 1) settings.output = args[0] as DashQLShellOutput;
                return settings.output === 'table'
                    ? `Query output: table (the first ${SHELL_PREVIEW_ROW_LIMIT} rows in the shell)`
                    : 'Query output: overlay';
            },
        ]);
    }
    register([
        'help',
        'List available dot commands',
        () => {
            const width = Math.max(...Array.from(commands.keys(), name => name.length)) + 3;
            return Array.from(commands.values(), command => `.${command[0]}`.padEnd(width) + command[1]).join('\n');
        },
    ]);
    for (const command of extensions) register(command);
    return commands;
}

function formatElapsed(elapsedMs: number): string {
    if (elapsedMs < 1000) return `${Math.round(elapsedMs)} ms`;
    if (elapsedMs < 60_000) return `${(elapsedMs / 1000).toFixed(3)} s`;
    const totalSeconds = Math.floor(elapsedMs / 1000);
    const milliseconds = Math.floor(elapsedMs) % 1000;
    const seconds = totalSeconds % 60;
    const totalMinutes = Math.floor(totalSeconds / 60);
    const minutes = totalMinutes % 60;
    const hours = Math.floor(totalMinutes / 60);
    const suffix = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(milliseconds).padStart(3, '0')}`;
    return hours === 0 ? suffix : `${String(hours).padStart(2, '0')}:${suffix}`;
}
