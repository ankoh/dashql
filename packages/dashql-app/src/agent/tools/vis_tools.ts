// The tools that read, change and check the visualization of a script
import * as vegaLite from 'vega-lite';
import * as core from '@akohn/dashql';

import { CHART_IMAGE_HEIGHT, CHART_IMAGE_WIDTH, chartSpecProblems, compileProblems, type VegaLiteCompile } from '@akohn/dashql/platform/workbook/chart_config';
import { KPI_CARD_ROWS, kpiProblems, readKpi } from '@akohn/dashql/platform/workbook/kpi_reading';
import type { RunEvent } from '@akohn/dashql/platform/workbook/run_events';
import { scriptDisplayName } from '@akohn/dashql/platform/workbook/script_types';
import type { ScriptData } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import type { Runtime } from '@akohn/dashql/runtime';

import { renderVegaLitePng } from '@akohn/dashql-react/vegalite/vegalite_image';
import { arrowTableToRows, CHART_ROWS } from '@akohn/dashql-react/vegalite/vegalite_rows';

import { countOf } from '../../utils/count.js';
import { describeKpi, diagnosticsText, type AgentDiagnostic } from '../agent_output.js';
import { EXIT_FAILED, EXIT_OK, fail, integerArg, namedScript, scriptDiagnostics, scriptOf, stringArg, usage, workbookOf, type AgentToolHandler } from './agent_tool.js';
import { followRun, runForAgent } from './run_tool.js';

/// The problems of the `@vis` tags of a script: the diagnostics of its analysis that point into the tags
function visTagProblems(script: ScriptData, diagnostics: readonly AgentDiagnostic[]): string[] {
    const tags = (script.editorUpdate?.commentTags ?? []).flatMap(tag => tag.name === 'vis' && tag.textSpan != null
        ? [{ from: Number(tag.textSpan.offset), to: Number(tag.textSpan.offset + tag.textSpan.length) }]
        : []);
    return diagnostics
        .filter(diagnostic => diagnostic.offset != null && tags.some(tag => diagnostic.offset! >= tag.from && diagnostic.offset! < tag.to))
        .map(diagnostic => diagnostic.message);
}

/// The query that a script visualizes: the one with the `@vis` tag, else the last one
function visStatementOf(script: ScriptData): number | null {
    return script.annotations.visualizeQuery?.statementId ?? script.annotations.lastStatementId ?? null;
}

/// `vis read`: the `@vis` tag of a script as it is written, its type and options, then the content that `vis edit` takes
export const visReadTool: AgentToolHandler = {
    name: 'vis read',
    describe: args => `Read the visualization of ${namedScript(args)}`,
    async run(host, call, reply) {
        const workbook = workbookOf(host.runtime, call.workbookId);
        const { fileName, scriptKey } = scriptOf(host.runtime, workbook, stringArg(call.args, 'script'));
        const name = scriptDisplayName(fileName);
        const { script } = await scriptDiagnostics(host.runtime, call.workbookId, scriptKey);
        const statementId = visStatementOf(script);
        const tag = statementId == null ? null : script.scriptSession.readVisRenderer(statementId);
        if (tag == null) fail(`${name} has no visualization, add one with dashql vis edit ${name}`);
        reply.out(`@vis ${tag}\n`);
        return EXIT_OK;
    },
};

/// The types that `vis edit` writes
const VIS_TYPES = ['vegalite', 'kpi', 'markdown', 'table'] as const;

/// The messages of the `@vis` tags of a text, analyzed on its own: the columns of tables are unknown and not checked
function visTagMessages(runtime: Runtime, text: string): string[] {
    const catalog = runtime.core.createCatalog();
    const script = runtime.core.createScript(catalog);
    try {
        script.insertTextAt(0, text);
        script.analyze();
        return script.getAnalyzed().read().unpack().errors
            .filter(error => error.errorType === core.buffers.analyzer.AnalyzerErrorType.INVALID_VIS_TAG)
            .map(error => typeof error.message === 'string' ? error.message : '');
    } finally {
        script.destroy();
        catalog.destroy();
    }
}

/// `vis edit`: write the `@vis` tag of the last query of a script. The content is checked first, one with problems leaves
/// the script as it is.
export const visEditTool: AgentToolHandler = {
    name: 'vis edit',
    describe: args => `Visualize ${namedScript(args)}`,
    async run(host, call, reply) {
        const { runtime } = host;
        const workbook = workbookOf(runtime, call.workbookId);
        const { fileName, scriptKey } = scriptOf(runtime, workbook, stringArg(call.args, 'script'));
        const name = scriptDisplayName(fileName);
        const type = VIS_TYPES.find(type => type === call.args.type);
        if (type == null) usage(`name the type of the visualization: ${VIS_TYPES.join(', ')}`);
        if (type !== 'table' && call.input == null) usage(`missing input, the content of the type ${type}`);
        const content = call.input ?? '';

        const { script } = await scriptDiagnostics(runtime, call.workbookId, scriptKey);
        const statementId = visStatementOf(script);
        if (statementId == null) fail(`${name} has no query to visualize`);
        let text: string;
        let others: string[];
        try {
            text = script.scriptSession.rewriteVisRenderer(statementId, type, content);
            // The messages of the other tags of the script say nothing about the content
            others = visTagMessages(runtime, script.scriptSession.rewriteVisRenderer(statementId, null));
        } catch (error) {
            fail(`${error instanceof Error ? error.message : stringifyError(error)}, ${name} is unchanged`);
        }
        // The core read the content as options and a JSON object
        const spec = type === 'vegalite' ? JSON.parse(content.slice(content.indexOf('{'))) as Record<string, unknown> : null;
        const problems = [
            ...(spec == null ? [] : compileProblems(vegaLite.compile as unknown as VegaLiteCompile, spec)),
            ...visTagMessages(runtime, text).filter(message => !others.includes(message)),
        ];
        if (problems.length > 0) fail(`the ${type} content has problems, ${name} is unchanged:\n${problems.map(problem => `  - ${problem}`).join('\n')}`);

        const outcome = runtime.dispatch({ workbook: call.workbookId }, { kind: 'setScriptText', value: { scriptKey, text } });
        if (!outcome.ok) fail(outcome.error ?? 'DashQL could not change the script');
        runtime.flush();
        host.onEdited(call.workbookId, fileName);
        host.onFollow(call.workbookId, scriptKey, 'script');
        const analyzed = await scriptDiagnostics(runtime, call.workbookId, scriptKey);
        const hints = spec == null ? [] : chartSpecProblems(spec, null);
        reply.out(`${name} shows @vis ${type}, check it with dashql vis render ${name}\n${hints.map(hint => `  - ${hint}\n`).join('')}${diagnosticsText(name, analyzed.text, analyzed.diagnostics)}`);
        return EXIT_OK;
    },
};

/// `vis render`: check the visualization of a script against its result, render a chart as PNG
export const visRenderTool: AgentToolHandler = {
    name: 'vis render',
    describe: args => `Check the visualization of ${namedScript(args)}`,
    async run(host, call, reply, signal) {
        const { runtime } = host;
        const workbook = workbookOf(runtime, call.workbookId);
        const script = scriptOf(runtime, workbook, stringArg(call.args, 'script'));
        const { fileName } = script;
        const name = scriptDisplayName(fileName);
        const size = {
            width: integerArg(call.args, 'width', CHART_IMAGE_WIDTH, 1, 4096),
            height: integerArg(call.args, 'height', CHART_IMAGE_HEIGHT, 1, 4096),
        };
        // The chart as the page analyzed it, with the problems of its tags, e.g. a spec that is no JSON
        const analyzed = await scriptDiagnostics(runtime, call.workbookId, script.scriptKey);
        const vis = analyzed.script.annotations.visualizeQuery;
        const problems = visTagProblems(analyzed.script, analyzed.diagnostics);
        if (vis == null) {
            reply.out(`${name} has no visualization: add one with dashql vis edit ${name}, see dashql guide\n${problems.map(problem => `  - ${problem}\n`).join('')}`);
            return EXIT_FAILED;
        }
        // The core adds the schema and the query as data, the spec of the tag has neither
        const { $schema: _schema, data: _data, ...spec } = vis.renderer === 'vegalite' ? vis.vegaLiteSpec as unknown as Record<string, unknown> : {};
        const tag = {
            renderer: vis.renderer,
            spec: vis.renderer === 'vegalite' ? spec : null,
            kpi: vis.renderer === 'kpi' ? vis.kpiSpec : null,
        };
        if (tag.spec != null) problems.push(...compileProblems(vegaLite.compile as unknown as VegaLiteCompile, tag.spec));

        // The result of the script is the data of the chart
        let done: Extract<RunEvent, { type: 'script_done' }> | null = null;
        const failures: string[] = [];
        // The run reads the rows that the view reads: the first rows that a chart draws, the rows of a KPI card
        const rows = tag.spec != null ? CHART_ROWS : KPI_CARD_ROWS;
        await runForAgent(host, workbook, [fileName], call.args.refresh === true, rows, signal, event => {
            followRun(host, workbook, event);
            switch (event.type) {
                case 'script_done':
                    if (event.script === fileName) done = event;
                    break;
                case 'script_failed':
                    failures.push(`${scriptDisplayName(event.script)} failed: ${event.error}`);
                    break;
                case 'script_not_run':
                    failures.push(`${scriptDisplayName(event.script)} did not run: ${event.reason}`);
                    break;
                case 'connection_failed':
                    failures.push(`the connection ${event.connection} failed: ${event.error}`);
                    break;
                case 'run_failed':
                    failures.push(`the run failed: ${event.error}`);
                    break;
            }
        });
        if (signal.aborted) return EXIT_FAILED;
        const result = done as Extract<RunEvent, { type: 'script_done' }> | null;
        const table = result?.table ?? null;
        const columns = table?.schema.fields.map(field => field.name) ?? null;
        if (tag.spec != null) problems.push(...chartSpecProblems(tag.spec, columns));
        const resultRows = result?.rows ?? null;
        let out = `${name}: @vis ${tag.renderer}${resultRows == null ? ', no result' : `, ${countOf(resultRows, 'row')}`}${columns == null ? '' : `, columns ${columns.join(', ') || 'none'}`}\n`;
        for (const failure of failures) out += `  ${failure}\n`;
        if (result == null) problems.push('the script has no result, the chart is not rendered');

        // A KPI card is checked with the rows of the result
        if (tag.kpi != null && table != null && resultRows != null) {
            if (resultRows > table.numRows) {
                problems.push(`⚠ the result has ${resultRows} rows, the KPI card reads only the last ${KPI_CARD_ROWS}: aggregate the query, e.g. by day or week`);
            } else {
                const reading = readKpi(table, tag.kpi);
                if (reading.missing == null) out += `  KPI card: ${describeKpi(reading, tag.kpi, analyzed.script.annotations.caption ?? null)}\n`;
                problems.push(...kpiProblems(reading, columns ?? []));
            }
        }

        // The PNG of a Vega-Lite chart, as the image download of the feed renders it: the spec that was checked above with
        // the first rows of the result that the run read, at most as many as a chart draws
        let wrote: string | null = null;
        if (vis.renderer === 'vegalite' && result != null && resultRows != null) {
            if (resultRows > CHART_ROWS) {
                problems.push(`⚠ the result has ${resultRows} rows, the chart draws only the first ${CHART_ROWS} and warns about the others: aggregate the query, e.g. by day or week`);
            }
            try {
                if (table == null) throw new Error('the result has no rows to draw');
                const image = await renderVegaLitePng(vis.vegaLiteSpec, arrowTableToRows(table), { ...size, highlight: vis.highlightColumn });
                const path = await host.writeFile(call.workbookId, 'chart', `${name}.png`, image.png);
                wrote = `${path} (${image.width}x${image.height} pixels)`;
            } catch (error) {
                problems.push(`DashQL did not render the chart: ${error instanceof Error ? error.message : stringifyError(error)}`);
            }
        }
        out += problems.length > 0 ? `Problems:\n${problems.map(problem => `  - ${problem}\n`).join('')}` : 'No problems.\n';
        if (wrote != null) out += `Wrote ${wrote}, look at it to check the chart\n`;
        reply.out(out);
        return problems.length > 0 ? EXIT_FAILED : EXIT_OK;
    },
};
