import * as core from '@akohn/dashql';
import { describe, expect, it } from 'vitest';

import { DataflowEdgeKind, deriveDataflowGraph, mergeDataflowGraph, statementTypeLabel, type DataflowGraph, type DataflowScript } from './dataflow_graph.js';
import { analyzedTestWorkbook } from './dataflow_test_workbook.js';

function edges(graph: DataflowGraph): string[] {
    const name = (key: number) => graph.scripts.find(s => s.scriptKey === key)?.fileName;
    const source = (e: DataflowGraph['edges'][number]) => (e.source.connection != null ? `@${e.source.connection}` : `${name(e.source.scriptKey!)}.${e.fromStatement}`);
    return graph.edges.map(e => `${source(e)} -> ${name(e.to.scriptKey)}.${e.to.statementId} ${e.kind} ${e.name}`.trimEnd());
}

describe('dataflow graph', () => {
    it('derives the statements and the edges of a workbook from the derived view of the runtime', async () => {
        const test = await analyzedTestWorkbook([
            ['schema.sql', 'create table t (a int);\ninsert into t values (1)'],
            ['report.sql', 'select a\nfrom t'],
            ['chart.sql', 'select * from :report'],
        ]);
        const graph = deriveDataflowGraph(null, test.derived, test.scripts);
        expect(graph.scripts.map(s => s.fileName)).toEqual(['schema.sql', 'report.sql', 'chart.sql']);
        expect(graph.scripts[0].statements.map(s => [statementTypeLabel(s.statementType), s.label])).toEqual([['CREATE', 't'], ['INSERT', 't']]);
        // A query is labeled with its first line
        expect(graph.scripts[1].statements.map(s => s.label)).toEqual(['select a']);
        expect(graph.connections).toEqual([{ connectionId: 'main' }]);
        expect(edges(graph)).toEqual([
            // The create computes its table on the connection, the other statements read it
            '@main -> schema.sql.0 connection',
            'schema.sql.0 -> schema.sql.1 table t',
            'schema.sql.1 -> report.sql.0 table t',
            'report.sql.0 -> chart.sql.0 inline report',
        ]);
        // The same derived view gives the same graph, derived again it keeps its identity
        const derived = deriveDataflowGraph(null, test.derived, test.scripts);
        expect(derived).not.toBe(graph);
        expect(derived).toEqual(graph);
        expect(deriveDataflowGraph(graph, test.derived, test.scripts)).toBe(graph);
        await test.runtime.destroy();
    });

    it('labels statement types with their first word', () => {
        const StatementType = core.buffers.parser.StatementType;
        expect(statementTypeLabel(StatementType.CREATE_TABLE_AS)).toBe('CREATE');
        expect(statementTypeLabel(StatementType.DROP_VIEW)).toBe('DROP');
        expect(statementTypeLabel(StatementType.SELECT)).toBe('SELECT');
    });
});

describe('dataflow graph merge', () => {
    const SELECT = core.buffers.parser.StatementType.SELECT;
    const statement = (statementId: number, label: string) => ({ statementId, statementType: SELECT, target: null, from: 0, to: 1, label });
    const script = (scriptKey: number, statements: number, current = true): DataflowScript => ({
        scriptKey,
        fileName: `${scriptKey}.sql`,
        connectionId: 'main',
        statements: Array.from({ length: statements }, (_, i) => statement(i, `s${i}`)),
        current,
    });
    const edge = (from: number, to: number) => ({
        key: `script:${from}.0>script:${to}.0:table:t`,
        source: { scriptKey: from },
        fromStatement: 0,
        to: { scriptKey: to, statementId: 0 },
        kind: DataflowEdgeKind.Table,
        name: 't',
    });

    it('keeps the statements and the edges of a script that is being edited', () => {
        const previous = { scripts: [script(1, 1), script(2, 1)], inputs: [], connections: [], edges: [edge(1, 2)] };
        const next = { scripts: [script(1, 1), { ...script(2, 0), current: false }], inputs: [], connections: [], edges: [] };
        const merged = mergeDataflowGraph(previous, next);
        expect(merged.scripts[0]).toBe(previous.scripts[0]);
        expect(merged.scripts[1].statements).toBe(previous.scripts[1].statements);
        expect(merged.scripts[1].current).toBe(false);
        expect(merged.edges).toEqual([edge(1, 2)]);
    });

    it('drops the edges of scripts that are gone and keeps the identity of an unchanged graph', () => {
        const previous = { scripts: [script(1, 1), script(2, 1)], inputs: [], connections: [], edges: [edge(1, 2)] };
        expect(mergeDataflowGraph(previous, { scripts: [script(1, 1), script(2, 1)], inputs: [], connections: [], edges: [edge(1, 2)] })).toBe(previous);
        const merged = mergeDataflowGraph(previous, { scripts: [{ ...script(1, 0), current: false }], inputs: [], connections: [], edges: [] });
        expect(merged.edges).toEqual([]);
    });
});
