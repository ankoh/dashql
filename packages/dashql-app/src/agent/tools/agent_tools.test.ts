import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import * as dashql from '@akohn/dashql';

import { newDefaultHyperWasmConnection } from '@akohn/dashql/platform/connections/connection_params';
import { TestLogger } from '@akohn/dashql/platform/testing/test_logger';
import type { Runtime } from '@akohn/dashql/runtime';
import { testRuntime } from '@akohn/dashql/runtime/testing/test_runtime';

import type { AgentSessionEvent } from '../agent_session_state.js';
import commands from './agent_commands.generated.json' with { type: 'json' };
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, type AgentCall, type AgentToolHost } from './agent_tool.js';
import { AGENT_TOOLS, runAgentStep, runAgentTool } from './agent_tools.js';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;
let dql: dashql.DashQL;
let runtime: Runtime;
let host: AgentToolHost & { onEdited: Mock<AgentToolHost['onEdited']>; onFollow: Mock<AgentToolHost['onFollow']> };
let workbookId: string;

beforeAll(async () => {
    dql = await dashql.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED });
});
beforeEach(() => {
    runtime = testRuntime(dql);
    runtime.createConnection(newDefaultHyperWasmConnection(), 'embedded');
    workbookId = runtime.createWorkbook('embedded', 'Sales', false).workbookId;
    runtime.flush();
    host = {
        runtime,
        results: null,
        isConnectionAllowed: (_workbook, connectionId) => connectionId === 'embedded',
        writeFile: async (_workbookId, kind, name) => `${kind === 'chart' ? 'charts' : 'results'}/${name}`,
        onEdited: vi.fn<AgentToolHost['onEdited']>(),
        onFollow: vi.fn<AgentToolHost['onFollow']>(),
        logger: new TestLogger(),
    };
});
afterEach(async () => {
    await runtime.destroy();
});

/// Run a command, the text that it printed and its exit code
async function call(command: string, args: Record<string, unknown> = {}, input: string | null = null): Promise<{ exit: number; out: string; err: string }> {
    let out = '';
    let err = '';
    const request: AgentCall = { workbookId, command, args, input };
    const exit = await runAgentTool(host, request, { out: text => { out += text; }, err: text => { err += text; } }, new AbortController().signal);
    return { exit, out, err };
}

describe('the tools of the agent', () => {
    it('answers every command of dashql', async () => {
        expect(AGENT_TOOLS.map(tool => tool.name)).toEqual(commands.commands.map(command => command.name));
        const guide = await call('guide');
        expect([guide.exit, guide.out.includes('How to work:')]).toEqual([EXIT_OK, true]);
    });

    it('tells a model the arguments of a tool as JSON schema', () => {
        expect(AGENT_TOOLS.find(tool => tool.name === 'vis edit')!.parameters).toEqual({
            type: 'object',
            properties: {
                script: { type: 'string', description: expect.any(String) },
                type: { type: 'string', enum: ['vegalite', 'kpi', 'markdown', 'table'], description: expect.any(String) },
                input: { type: 'string', description: expect.any(String) },
            },
            required: ['script', 'type'],
            additionalProperties: false,
        });
    });

    it('tells the start and the end of a call as a step of the turn', async () => {
        const events: AgentSessionEvent[] = [];
        const reply = { out: vi.fn(), err: vi.fn() };
        const run = (command: string, args: Record<string, unknown>) =>
            runAgentStep(host, { workbookId, command, args, input: null }, 'call:1', reply, new AbortController().signal, event => events.push(event));
        expect(await run('scripts', {})).toBe(EXIT_OK);
        expect(await run('teleport', {})).toBe(EXIT_USAGE);
        const step = (status: string) => ({ status, toolUseId: 'call:1' });
        expect(events).toEqual([
            { event: 'PreToolUse', ...step('List the scripts') },
            { event: 'PostToolUse', ...step('List the scripts') },
            { event: 'PreToolUse', ...step('dashql teleport') },
            { event: 'PostToolUse', ...step('dashql teleport'), error: 'DashQL knows no command teleport, update the app' },
        ]);
    });

    it('tells what a call does in one line', () => {
        const describeCall = (command: string, args: Record<string, unknown>) => AGENT_TOOLS.find(tool => tool.name === command)!.describe(args);
        expect(describeCall('scripts', {})).toBe('List the scripts');
        expect(describeCall('script edit', { script: 'scripts/orders.sql' })).toBe('Write orders');
        expect(describeCall('script read', {})).toBe('Read a script');
        expect(describeCall('run', { scripts: [] })).toBe('Run all scripts');
        expect(describeCall('run', { scripts: ['a', 'b.sql', 3] })).toBe('Run a, b');
        expect(describeCall('catalog', { connection: 'hyper' })).toBe('Look up the tables of hyper');
        expect(describeCall('catalog', {})).toBe('Look up the tables');
        expect(describeCall('vis render', { script: 'chart' })).toBe('Check the visualization of chart');
    });

    it('names a script by its name or its file in any case', async () => {
        await call('script edit', { script: 'orders' }, 'select 1');
        const changed = await call('script edit', { script: 'scripts/Orders.SQL' }, 'select 2');
        expect([changed.exit, changed.out.split('\n')[0]]).toEqual([EXIT_OK, 'Changed orders on embedded']);
        expect((await call('script read', { script: 'ORDERS' })).out).toBe('select 2\n');
        const spaced = await call('script edit', { script: 'my report' }, 'select 3');
        expect(spaced.out).toContain('Created my report on embedded');
        expect((await call('script read', { script: 'My Report.sql' })).out).toBe('select 3\n');
        expect((await call('scripts')).out).not.toContain('orders-2');
    });

    it('creates a script, reads it, changes it and lists it', async () => {
        const created = await call('script edit', { script: 'orders' }, 'select 1 as one');
        expect(created.exit).toBe(EXIT_OK);
        expect(created.out).toContain('Created orders on embedded');
        expect(created.out).toContain('orders: no diagnostics');
        expect(host.onEdited).toHaveBeenCalledWith(workbookId, 'orders.sql');
        expect(host.onFollow).toHaveBeenCalledWith(workbookId, expect.any(Number), 'script');

        expect(await call('script read', { script: 'orders.sql' })).toEqual({ exit: EXIT_OK, out: 'select 1 as one\n', err: '' });
        const changed = await call('script edit', { script: 'orders' }, 'select 2 as two');
        expect(changed.out).toContain('Changed orders');
        expect((await call('script read', { script: 'orders' })).out).toBe('select 2 as two\n');

        const listed = await call('scripts');
        expect(listed.exit).toBe(EXIT_OK);
        expect(listed.out).toContain('Workbook "Sales"');
        expect(listed.out).toContain('embedded');
        expect(listed.out).toMatch(/orders {2}1 line {2}on embedded/);
    });

    it('fails on scripts that the workbook lacks, connections that the agent may not use and missing text', async () => {
        const missing = await call('script read', { script: 'nope' });
        expect(missing.exit).toBe(EXIT_FAILED);
        expect(missing.err).toContain('the workbook has no script nope');
        const connection = await call('script edit', { script: 'x', connection: 'trino' }, 'select 1');
        expect(connection.exit).toBe(EXIT_FAILED);
        expect(connection.err).toContain('you may not use the connection trino');
        const noText = await call('script edit', { script: 'x' });
        expect(noText.exit).toBe(EXIT_USAGE);
        expect(noText.err).toContain('missing input');
        const unknown = await call('drop');
        expect(unknown.exit).toBe(EXIT_USAGE);
        // dashql only types the arguments, the page checks their ranges
        const rows = await call('run', { scripts: [], rows: 10001 });
        expect(rows.exit).toBe(EXIT_USAGE);
        expect(rows.err).toBe('error: rows takes a number from 0 to 10000\n');
        await call('script edit', { script: 'chart' }, 'select 1');
        const width = await call('vis render', { script: 'chart', width: 0 });
        expect([width.exit, width.err]).toEqual([EXIT_USAGE, 'error: width takes a number from 1 to 4096\n']);
    });

    it('moves a script in the feed', async () => {
        await call('script edit', { script: 'a' }, 'select 1');
        await call('script edit', { script: 'b' }, 'select 2');
        await call('script edit', { script: 'c' }, 'select 3');
        expect((await call('script move', { script: 'c', first: true })).out).toBe('c, a, b\n');
        expect((await call('script move', { script: 'a', after: 'b' })).out).toBe('c, b, a\n');
        expect((await call('script move', { script: 'a', before: 'c' })).out).toBe('a, c, b\n');
        expect((await call('script move', { script: 'a' })).exit).toBe(EXIT_USAGE);
    });

    it('lints and formats a script', async () => {
        await call('script edit', { script: 'broken' }, 'select from where');
        const linted = await call('script lint', { script: 'broken' });
        expect(linted.exit).toBe(EXIT_FAILED);
        expect(linted.out).toMatch(/broken: [1-9]\d* errors?/);
        expect(linted.out).toContain('│ select from where');

        await call('script edit', { script: 'pretty' }, 'SELECT   1 AS one');
        const formatted = await call('script format', { script: 'pretty' });
        expect(formatted.exit).toBe(EXIT_OK);
        expect((await call('script read', { script: 'pretty' })).out).not.toBe('SELECT   1 AS one\n');
        expect((await call('script format', { script: 'pretty' })).out).toContain('is formatted');
    });

    it('prints the catalog of the connections that the agent may use', async () => {
        const catalog = await call('catalog');
        expect(catalog.exit).toBe(EXIT_OK);
        expect(catalog.out).toContain('-- ');
        expect(catalog.out).toContain('(embedded)');
        expect((await call('catalog', { connection: 'trino' })).exit).toBe(EXIT_FAILED);
    });

    it('checks the chart of a script without one', async () => {
        await call('script edit', { script: 'plain' }, 'select 1 as one');
        const vis = await call('vis render', { script: 'plain' });
        expect(vis.exit).toBe(EXIT_FAILED);
        expect(vis.out).toContain('plain has no visualization');
    });

    it('writes a Vega-Lite spec into the tag of a script and reads it back', async () => {
        await call('script edit', { script: 'sales' }, "/**\n * Revenue per region\n */\nselect 'emea' as region, 10 as revenue");
        const none = await call('vis read', { script: 'sales' });
        expect([none.exit, none.err]).toEqual([EXIT_FAILED, 'error: sales has no visualization, add one with dashql vis edit sales\n']);
        const spec = { mark: 'bar', encoding: { x: { field: 'region', type: 'nominal' }, y: { field: 'revenue', type: 'quantitative' } } };
        const edit = (value: unknown) => call('vis edit', { script: 'sales', type: 'vegalite' }, JSON.stringify(value));
        const read = async () => {
            const [type, ...content] = (await call('vis read', { script: 'sales' })).out.split('\n');
            return [type, JSON.parse(content.join('\n'))];
        };
        host.onEdited.mockClear();
        const edited = await edit(spec);
        expect([edited.exit, edited.err]).toEqual([EXIT_OK, '']);
        expect(edited.out).toContain('sales shows @vis vegalite');
        expect(host.onEdited).toHaveBeenCalledWith(workbookId, 'sales.sql');
        const text = (await call('script read', { script: 'sales' })).out;
        expect(text).toContain('Revenue per region');
        expect(text).toContain("select 'emea' as region, 10 as revenue");
        expect(await read()).toEqual(['@vis vegalite', spec]);
        // Another spec replaces the first one
        await edit({ ...spec, mark: 'line' });
        expect((await call('script read', { script: 'sales' })).out.match(/@vis/g)).toHaveLength(1);
        expect(await read()).toEqual(['@vis vegalite', { ...spec, mark: 'line' }]);
    });

    it.each([
        ['kpi', 'value=revenue', '@vis kpi value=revenue\n'],
        ['kpi', '', '@vis kpi\n'],
        ['markdown', '# {{revenue}}\nper year\n', '@vis markdown\n# {{revenue}}\nper year\n'],
        ['table', null, '@vis table\n'],
    ])('writes and reads a visualization of the type %s', async (type, content, tag) => {
        await call('script edit', { script: 'sales' }, 'select 1 as revenue');
        const edited = await call('vis edit', { script: 'sales', type }, content);
        expect([edited.exit, edited.err]).toEqual([EXIT_OK, '']);
        expect((await call('vis read', { script: 'sales' })).out).toBe(tag);
    });

    it('leaves the script as it is when the content of a visualization has problems', async () => {
        await call('script edit', { script: 'sales' }, 'select 1 as revenue');
        const reject = async (type: string, content: string | null) => {
            const { exit, err } = await call('vis edit', { script: 'sales', type }, content);
            expect((await call('script read', { script: 'sales' })).out).toBe('select 1 as revenue\n');
            return [exit, err];
        };
        expect(await reject('pie', '')).toEqual([EXIT_USAGE, expect.stringContaining('vegalite, kpi, markdown, table')]);
        expect(await reject('vegalite', null)).toEqual([EXIT_USAGE, expect.stringContaining('missing input')]);
        expect(await reject('vegalite', '{"mark": ')).toEqual([EXIT_FAILED, expect.stringMatching(/invalid Vega-Lite JSON.*sales is unchanged/)]);
        expect(await reject('vegalite', '[1]')).toEqual([EXIT_FAILED, expect.stringContaining('JSON object')]);
        expect(await reject('vegalite', '{"encoding": {}}')).toEqual([EXIT_FAILED, expect.stringContaining('has problems, sales is unchanged')]);
        expect(await reject('vegalite', '{"mark": "bar", "encoding": {"x": {"field": "profit", "type": "nominal"}}}')).toEqual([EXIT_FAILED, expect.stringContaining('profit')]);
        expect(await reject('kpi', 'value=profit')).toEqual([EXIT_FAILED, expect.stringContaining('profit')]);
        expect(await reject('markdown', ' ')).toEqual([EXIT_FAILED, expect.stringContaining('must not be empty')]);
    });

    it('tells the problems of a @vis tag, e.g. a spec that is no JSON', async () => {
        await call('script edit', { script: 'broken_chart' }, `/**
 * @vis vegalite
 * {"mark": "bar",
 */
select 1 as one`);
        const vis = await call('vis render', { script: 'broken_chart' });
        expect(vis.exit).toBe(EXIT_FAILED);
        expect(vis.out).toContain('broken_chart has no visualization');
        expect(vis.out).toMatch(/ {2}- invalid Vega-Lite JSON: /);
        // The chart of the analysis of the page
        await call('script edit', { script: 'broken_chart' }, `/**
 * @vis vegalite
 * {"mark": "bar", "encoding": {"x": {"field": "one", "type": "nominal"}}, "width": 300}
 */
select 1 as one`);
        const fixed = await call('vis render', { script: 'broken_chart' });
        expect(fixed.out).toContain('broken_chart: @vis vegalite');
        expect(fixed.out).toContain('leave the size to DashQL');
    });
});
