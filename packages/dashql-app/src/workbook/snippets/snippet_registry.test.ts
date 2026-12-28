import * as dashql from '@akohn/dashql';

import { beforeAll, describe, expect, it } from 'vitest';

import { ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import { SNIPPET_DATASETS_FOLDER, SNIPPET_ROOT_CONNECTORS } from './snippet.js';
import { buildSnippetRegistry, bundledSnippetFiles, getBundledSnippets, searchSnippets, snippetText, snippetsForConnector } from './snippet_registry.js';
import { createScriptFormatConfig, formatSqlText, formattingDialectForConnector } from '../scripts/script_format.js';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;

let core: dashql.DashQL;
beforeAll(async () => {
    core = await dashql.DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED });
});

/// A snippet file with a description
function file(body = 'select 1;', description = 'Selects one.'): string {
    return `/**\n * ${description}\n */\n${body}`;
}

/// The scanner and parser errors of a text
function parseErrors(text: string): string[] {
    const catalog = core.createCatalog();
    const script = core.createScript(catalog);
    try {
        script.insertTextAt(0, text);
        script.parse();
        const parsed = script.getParsed();
        const reader = parsed.read();
        const errors: string[] = [];
        for (let i = 0; i < reader.scannerErrorsLength(); ++i) errors.push(reader.scannerErrors(i)!.message() ?? '');
        for (let i = 0; i < reader.parserErrorsLength(); ++i) errors.push(reader.parserErrors(i)!.message() ?? '');
        return errors;
    } finally {
        script.destroy();
        catalog.destroy();
    }
}

describe('Snippet registry', () => {
    it('reads the bundled snippets without errors, their folders are the categories', () => {
        const files = bundledSnippetFiles();
        const registry = buildSnippetRegistry(core, files);
        expect(registry.errors).toEqual([]);
        expect(Object.keys(files).length).toBeGreaterThan(0);
        expect(new Set(Object.keys(files).map(path => path.split('/')[0]))).toEqual(new Set(SNIPPET_ROOT_CONNECTORS.keys()));
        const folders = new Set(Object.keys(files).map(path => path.split('/').slice(1, -1).join('/')));
        expect(new Set(registry.snippets.map(snippet => snippet.category))).toEqual(folders);
        for (const snippet of registry.snippets) {
            for (const connector of snippet.connectors) {
                const path = snippet.paths.get(connector)!;
                expect(path.slice(path.indexOf('/') + 1), snippet.id).toEqual(`${snippet.id}.sql`);
                expect(SNIPPET_ROOT_CONNECTORS.get(path.split('/')[0])).toContain(connector);
            }
        }
        expect(registry.snippets[0].category).toEqual(SNIPPET_DATASETS_FOLDER);
        expect(getBundledSnippets(core)).toBe(getBundledSnippets(core));
    });

    it('parses the text of every bundled snippet for every connector', () => {
        const registry = getBundledSnippets(core);
        for (const snippet of registry.snippets) {
            for (const connector of snippet.connectors) {
                const text = snippetText(snippet, connector);
                expect(parseErrors(text), `${snippet.id} ${ConnectorType[connector]}`).toEqual([]);
            }
        }
    });

    // The browser formats the preview to its width, a snippet must not contain anything the formatter cannot format
    it('formats every bundled snippet for every connector', () => {
        const registry = getBundledSnippets(core);
        for (const snippet of registry.snippets) {
            for (const connector of snippet.connectors) {
                const config = createScriptFormatConfig(dashql.buffers.formatting.FormattingMode.PRETTY, false, 80,
                    dashql.buffers.formatting.KeywordCase.LOWER, formattingDialectForConnector(connector));
                const text = snippetText(snippet, connector);
                expect(formatSqlText(core, text, config), `${snippet.id} ${ConnectorType[connector]}`).not.toBeNull();
            }
        }
    });

    it('keeps the description in the text', () => {
        const registry = buildSnippetRegistry(core, {
            'hyper/json/access.sql': file('select 1;', 'Access a value.'),
        });
        const snippet = registry.byId.get('json/access')!;
        expect(snippetText(snippet, ConnectorType.HYPER)).toEqual(`${file('select 1;', 'Access a value.')}\n`);
    });

    it('merges the variants of a snippet in the roots', () => {
        const registry = buildSnippetRegistry(core, {
            'hyper/json/access.sql': file("select '{}'::json;"),
            'trino/json/access.sql': file("select json_extract_scalar('{}', '$.a');"),
            'd360/json/access.sql': file('select 1;'),
        });
        expect(registry.errors).toEqual([]);
        const snippet = registry.byId.get('json/access')!;
        expect(snippet.connectors.sort()).toEqual([ConnectorType.HYPER, ConnectorType.TRINO, ConnectorType.DBCOM, ConnectorType.SALESFORCE_DATA_CLOUD].sort());
        expect(snippet.paths.get(ConnectorType.HYPER)).toEqual('hyper/json/access.sql');
        expect(snippet.paths.get(ConnectorType.DBCOM)).toEqual('hyper/json/access.sql');
        expect(snippet.paths.get(ConnectorType.TRINO)).toEqual('trino/json/access.sql');
        expect(snippet.paths.get(ConnectorType.SALESFORCE_DATA_CLOUD)).toEqual('d360/json/access.sql');
        expect(snippetText(snippet, ConnectorType.TRINO)).toContain('json_extract_scalar');
        expect(snippetText(snippet, ConnectorType.HYPER)).toContain('::json');
    });

    it('reads snippets in nested folders', () => {
        const registry = buildSnippetRegistry(core, {
            'hyper/flows/agent-memory/01-create.sql': file(),
            'trino/flows/agent-memory/01-create.sql': file('select 2;'),
            'hyper/flows/overview.sql': file(),
            'hyper/a/b/c/d/deep.sql': file(),
            'hyper/datasets/tpch_1.sql': file(),
        });
        expect(registry.errors).toEqual([]);
        const snippet = registry.byId.get('flows/agent-memory/01-create')!;
        expect(snippet.category).toEqual('flows/agent-memory');
        expect(snippet.paths.get(ConnectorType.HYPER)).toEqual('hyper/flows/agent-memory/01-create.sql');
        expect(snippetText(snippet, ConnectorType.TRINO)).toContain('select 2');
        expect(registry.byId.get('flows/overview')!.category).toEqual('flows');
        expect(registry.byId.get('a/b/c/d/deep')!.category).toEqual('a/b/c/d');
        expect(registry.snippets[0].id).toEqual('datasets/tpch_1');
    });

    it('rejects an empty folder and a snippet without a folder', () => {
        const registry = buildSnippetRegistry(core, {
            'hyper/a//empty.sql': file(),
            'hyper/no-folder.sql': file(),
            'hyper/A/upper.sql': file(),
        });
        expect(registry.errors).toHaveLength(3);
        expect(registry.snippets).toEqual([]);
    });

    it('reports invalid snippet files', () => {
        const registry = buildSnippetRegistry(core, {
            'hyper/json/Bad Name.sql': file(),
            'json/no-engine.sql': file(),
            'oracle/json/unknown-engine.sql': file(),
            'hyper/json/vis.sql': `-- @vis table\n-- @end\n${file()}`,
            'hyper/json/no-body.sql': '/**\n * Nothing.\n */',
            'hyper/json/inline-comment.sql': file('select 1\n-- one\nwhere true;'),
            'hyper/json/no-description.sql': 'select 1;',
            'hyper/json/fine.sql': file(),
        });
        expect(registry.errors).toHaveLength(6);
        expect(registry.errors).toContainEqual(expect.stringContaining('vis.sql has a @vis tag'));
        expect(registry.errors).toContainEqual(expect.stringContaining('inline-comment.sql has comments after its description'));
        expect(registry.snippets.map(snippet => snippet.id)).toEqual(['json/fine', 'json/no-description']);
    });

    it('lists the snippets of a connector with the datasets first, then by path', () => {
        const registry = buildSnippetRegistry(core, {
            'hyper/json/access.sql': file(),
            'trino/json/access.sql': file(),
            'hyper/dates/month.sql': file(),
            'trino/dates/month.sql': file(),
            'hyper/dates/series.sql': file(),
            'hyper/datasets/tpch_1.sql': file(),
            'hyper/my-folder/anything.sql': file(),
            'd360/profiles/recent.sql': file(),
        });
        const ids = (connector: ConnectorType) => snippetsForConnector(registry, connector).map(snippet => snippet.id);
        expect(ids(ConnectorType.HYPER)).toEqual(['datasets/tpch_1', 'dates/month', 'dates/series', 'json/access', 'my-folder/anything']);
        expect(ids(ConnectorType.TRINO)).toEqual(['dates/month', 'json/access']);
        expect(ids(ConnectorType.DBCOM)).toEqual(ids(ConnectorType.HYPER));
        expect(ids(ConnectorType.SALESFORCE_DATA_CLOUD)).toEqual(['profiles/recent']);
    });
});

describe('Snippet search', () => {
    function ids(connector: ConnectorType, text: string): string[] {
        const registry = buildSnippetRegistry(core, {
            'hyper/dates/month.sql': file("select date_trunc('month', current_date);", 'The first day of the month.'),
            'trino/dates/month.sql': file("select date_trunc('month', current_date);", 'The first day of the month.'),
            'hyper/json/access.sql': file(`select '{"a": 1}'::json->'a';`, 'Read a field of a JSON object.'),
            'trino/strings/split.sql': file("select split('a,b', ',');", 'Split a text.'),
            'hyper/strings/percent.sql': file("select 0.5 * 100 || '%';", 'Format a share as 100%.'),
            'hyper/strings/like.sql': file("select 'a_b' like 'a\\_b';", 'Match names with an underscore.'),
        });
        expect(registry.errors).toEqual([]);
        return searchSnippets(registry, connector, text).map(snippet => snippet.id);
    }

    it('finds the snippets with the text in their id or text with the description, ignoring case', () => {
        expect(ids(ConnectorType.HYPER, 'json')).toEqual(['json/access']);
        expect(ids(ConnectorType.HYPER, 'FIRST DAY')).toEqual(['dates/month']);
        expect(ids(ConnectorType.HYPER, 'date_trunc')).toEqual(['dates/month']);
        expect(ids(ConnectorType.HYPER, 'nothing like this')).toEqual([]);
        // The words are one text, not searched one by one
        expect(ids(ConnectorType.HYPER, 'day first')).toEqual([]);
    });

    it('finds only the snippets of the connector', () => {
        expect(ids(ConnectorType.TRINO, 'split')).toEqual(['strings/split']);
        expect(ids(ConnectorType.HYPER, 'split')).toEqual([]);
        // Data Cloud has its own snippets
        expect(ids(ConnectorType.DBCOM, 'json')).toEqual(['json/access']);
        expect(ids(ConnectorType.SALESFORCE_DATA_CLOUD, 'json')).toEqual([]);
    });

    it('matches the wildcards of SQL literally', () => {
        expect(ids(ConnectorType.HYPER, '100%')).toEqual(['strings/percent']);
        expect(ids(ConnectorType.HYPER, "a_b'")).toEqual(['strings/like']);
        expect(ids(ConnectorType.HYPER, "'%'")).toEqual(['strings/percent']);
    });

    it('matches every snippet of the connector with an empty text, in the order of the registry', () => {
        expect(ids(ConnectorType.HYPER, '')).toEqual(['dates/month', 'json/access', 'strings/like', 'strings/percent']);
    });
});
