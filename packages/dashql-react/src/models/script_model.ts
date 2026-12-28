import * as React from 'react';

import type { ScriptData } from '@akohn/dashql/platform/workbook/workbook_scripts';

import { useRuntime, useScript, useScriptRun } from '../hooks.js';
import { useView } from '../use_view.js';
import { useOutdatedResult, type OutdatedResult } from './outdated_result.js';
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
    /// Cancel what runs for the script: the run that holds the workbook, the latest query without one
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

/// The operations of a script model
type ScriptOperations = Pick<ScriptModel, 'run' | 'cancel' | 'setText' | 'acceptDiff' | 'rejectDiff' | 'setVisSpec'>;

/// The model of a script of a workbook, null while the script is unknown. It renders again when the script, its latest
/// query, whether a run holds its workbook or whether the script waits for it changes, not with the steps of a run. The
/// operations keep their identity while the script keeps its key, so a part of a component that takes only some of
/// them doesn't render again with every keystroke.
export function useScriptModel(workbookId: string, scriptKey: number | null | undefined): ScriptModel | null {
    const runtime = useRuntime();
    const runScript = useScriptRun();
    const script = useScript(scriptKey);
    const query = useQueryModel(script?.latestQueryId ?? null);
    // Only whether a run holds the workbook, not the steps of the run
    const runActive = useView('run', workbookId, run => run?.active ?? false);
    const fileName = script?.fileName ?? null;
    const waiting = useView('run', workbookId, run => run?.state?.busy === true && fileName != null
        && run.state.waitingFiles.includes(fileName));
    const key = script?.scriptKey ?? null;
    const outdated = useOutdatedResult(workbookId, script?.scriptKey, waiting);
    const operations = React.useMemo((): ScriptOperations | null => key == null ? null : {
        run: async options => await runScript(workbookId, key, options),
        cancel: async () => await runtime.cancelScript(workbookId, key),
        setText: async text => { runtime.dispatch({ workbook: workbookId }, { kind: 'setScriptText', value: { scriptKey: key, text, withDiff: true } }); },
        acceptDiff: async () => { runtime.dispatch({ workbook: workbookId }, { kind: 'acceptPendingDiff', value: { scriptKey: key } }); },
        rejectDiff: async () => { runtime.dispatch({ workbook: workbookId }, { kind: 'rejectPendingDiff', value: { scriptKey: key } }); },
        setVisSpec: async spec => { runtime.dispatch({ workbook: workbookId }, { kind: 'setScriptVisSpec', value: { scriptKey: key, spec } }); },
    }, [runtime, runScript, workbookId, key]);
    return React.useMemo(
        () => script == null || operations == null ? null : { workbookId, script, query, runActive, waiting, outdated, ...operations },
        [workbookId, script, query, runActive, waiting, outdated, operations],
    );
}
