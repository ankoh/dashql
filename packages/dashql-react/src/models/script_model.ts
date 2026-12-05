import * as React from 'react';

import { ConnectionHealth } from '@akohn/dashql/platform/connections/connection_state';
import type { ScriptData } from '@akohn/dashql/platform/workbook/workbook_scripts';

import { useDispatch, useOptionalRuntime, useScript, useScriptRun, useViewSelector, useWorkbookInputs } from '../hooks.js';
import { useQueryModel, type QueryModel } from './query_model.js';

// The model of a script of a workbook (docs/agents/writing_components.md). A component that shows a script reads the
// model and calls its operations; the kinds, targets, actions, commands and handles of the runtime stay in this module.
// An operation that changes the state resolves once the store shows the change, the component renders with a new model
// right after: a model is the state of one render, it doesn't change after an await.
// Components take a model, so a test hands them a plain object (`fakeScriptModel` of `testing/fake_models.ts`) and
// another host may implement the interface over a state of its own.

/// A script of a workbook as a component shows it, and what the component can do with it
export interface ScriptModel {
    /// The workbook of the script
    readonly workbookId: string;
    /// The script: its text session, its staged diff, its annotations, its cached result
    readonly script: ScriptData;
    /// The model of the latest query of the script: its state, result and computation, null before its first run
    readonly query: QueryModel | null;
    /// Does a run of the workbook plan, run or stop, or hold the workbook? A script then starts no run of its own.
    readonly runActive: boolean;
    /// Does a run of the workbook still replace the result of the script? A view then shows that it waits, not the
    /// older result next to the new ones.
    readonly waiting: boolean;
    /// The result that the script shows although it no longer fits the script, and why no run replaced it; null while
    /// the result fits or the script waits for a run that replaces it
    readonly outdated: OutdatedResult | null;

    /// Run the script with the scripts it references, a refresh reads no cached results. Resolves once the run ended,
    /// a failure shows on the script.
    run(options?: { refresh?: boolean }): Promise<void>;
    /// Cancel what runs for the script: the run of the workbook while one is busy, the latest query otherwise
    cancel(): Promise<void>;
    /// Replace the text of the script. The rewrite is staged as a diff to accept or reject unless the script is blank.
    setText(text: string): Promise<void>;
    /// Keep the text of a staged rewrite
    acceptDiff(): Promise<void>;
    /// Restore the text before a staged rewrite
    rejectDiff(): Promise<void>;
    /// Stage a Vega-Lite spec for the `@vis vegalite` tag of the script, as a diff to accept or reject
    setVisSpec(spec: string): Promise<void>;
}

/// A result that a script shows although it no longer fits the script: the result of its stored file, computed for other
/// values of its inputs or for an earlier text, or computed over such a result upstream (`resultOutdated` of the script,
/// the core compares the keys, `outdatedBy` of the stored result names the scripts whose results don't fit them)
export interface OutdatedResult {
    /// The name of the connection of the script whose result is why, the script itself or the first one upstream, as
    /// the list of the connections numbers it, e.g. `Hyper #2`
    readonly connectionName: string;
    /// Is that connection not online? Then it is why no run replaced the result, a run waits for the connection.
    readonly offline: boolean;
    /// The file name of the script upstream whose result is why, e.g. `orders.sql`, null if it is the script itself
    readonly upstream: string | null;
    /// The inputs that the scripts whose results are why read, with their values now, the literals of their `@param`
    /// tags: the result doesn't show them
    readonly inputs: readonly OutdatedResultInput[];
}

/// An input that a script reads, with its value now
export interface OutdatedResultInput {
    readonly name: string;
    /// The SQL literal of the value, null without one
    readonly literal: string | null;
}

/// The operations of a script model
type ScriptOperations = Pick<ScriptModel, 'run' | 'cancel' | 'setText' | 'acceptDiff' | 'rejectDiff' | 'setVisSpec'>;

/// The model of a script of a workbook, null while the script is unknown. It renders again when the script, its latest
/// query, whether a run holds its workbook or whether the script waits for it changes, not with the steps of a run. The
/// operations keep their identity while the script keeps its key, so a part of a component that takes only some of
/// them doesn't render again with every keystroke.
export function useScriptModel(workbookId: string, scriptKey: number | null | undefined): ScriptModel | null {
    const runtime = useOptionalRuntime();
    const runScript = useScriptRun();
    const script = useScript(scriptKey);
    const query = useQueryModel(script?.latestQueryId ?? null);
    // Only whether a run holds the workbook, not the steps of the run
    const runActive = useViewSelector('run', workbookId, run => run?.state?.busy === true || run?.held != null);
    const fileName = script?.fileName ?? null;
    const waiting = useViewSelector('run', workbookId, run => run?.state?.busy === true && fileName != null
        && run.state.waitingFiles.includes(fileName));
    const key = script?.scriptKey ?? null;
    const outdated = useOutdatedResult(workbookId, script, waiting);
    const dispatch = useDispatch({ workbook: workbookId });
    const operations = React.useMemo((): ScriptOperations | null => key == null ? null : {
        run: async options => await runScript?.(workbookId, key, options),
        cancel: async () => await runtime?.cancelScript(workbookId, key),
        setText: text => dispatch({ kind: 'setScriptText', value: { scriptKey: key, text, withDiff: true } }).settled,
        acceptDiff: () => dispatch({ kind: 'acceptPendingDiff', value: { scriptKey: key } }).settled,
        rejectDiff: () => dispatch({ kind: 'rejectPendingDiff', value: { scriptKey: key } }).settled,
        setVisSpec: spec => dispatch({ kind: 'setScriptVisSpec', value: { scriptKey: key, spec } }).settled,
    }, [runtime, runScript, workbookId, key, dispatch]);
    return React.useMemo(
        () => script == null || operations == null ? null : { workbookId, script, query, runActive, waiting, outdated, ...operations },
        [workbookId, script, query, runActive, waiting, outdated, operations],
    );
}

const NO_CAUSES: readonly number[] = [];

/// The outdated result of a script, null while it shows none or waits for a run that replaces it. It renders again
/// when the connection that is why goes on- or offline or the inputs change, not with the other changes of the
/// connection. The script model holds it, a view that shows the result of a script without the model reads it here.
export function useOutdatedResult(workbookId: string, script: ScriptData | null, waiting: boolean): OutdatedResult | null {
    const shows = script?.resultOutdated === true && !waiting;
    const key = script?.scriptKey ?? null;
    // The scripts whose results don't fit them, the script itself or scripts upstream; the first one names the reason
    const causes = shows ? script?.storedResult?.outdatedBy ?? NO_CAUSES : NO_CAUSES;
    const cause = causes[0] ?? key;
    const upstreamKey = shows && cause !== key ? cause : null;
    const upstream = useViewSelector('script', upstreamKey, view => view?.fileName ?? null);
    const upstreamConnectionId = useViewSelector('script', upstreamKey, view => view?.connectionId ?? null);
    const connectionId = !shows ? null : upstreamKey != null ? upstreamConnectionId : script?.connectionId ?? null;
    // The name with the ordinal of the list, like the headers of the scripts name the connection
    const listedName = useViewSelector('connectionList', connectionId == null ? null : 'root',
        list => list?.connections.find(entry => entry.connectionId === connectionId)?.label.name ?? null);
    const viewName = useViewSelector('connection', connectionId, connection => connection?.label.name ?? null);
    const connectionName = listedName ?? viewName;
    const offline = useViewSelector('connection', connectionId, connection => connection?.connectionHealth !== ConnectionHealth.ONLINE);
    const inputs = useWorkbookInputs(shows ? workbookId : null);
    return React.useMemo((): OutdatedResult | null => {
        if (!shows || key == null) return null;
        const readers = causes.length > 0 ? causes : [key];
        const read = (inputs ?? [])
            .filter(input => input.consumers.some(consumer => readers.includes(consumer.scriptKey)))
            .map(input => ({ name: input.name, literal: input.literal }));
        return { connectionName: connectionName ?? 'The connection', offline: offline ?? true, upstream, inputs: read };
    }, [shows, key, causes, connectionName, offline, upstream, inputs]);
}
