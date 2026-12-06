import * as dashql from './index.js';

import { loadCoreWasm } from './testing/test_fixture.js';

let dql: dashql.DashQL | null = null;
beforeAll(async () => {
    const wasmBinary = await loadCoreWasm();
    dql = await dashql.DashQL.create({ wasmBinary });
    expect(dql).not.toBeNull();
});
afterEach(async () => {
    dql!.resetUnsafe();
});

const encoder = new TextEncoder();

function withParsed<T>(text: string, fn: (parsed: dashql.buffers.parser.ParsedScript, bytes: Uint8Array) => T): T {
    const catalog = dql!.createCatalog();
    const script = dql!.createScript(catalog);
    script.insertTextAt(0, text);
    script.parse();
    const parsed = script.getParsed();
    try {
        return fn(parsed.read(), encoder.encode(text));
    } finally {
        script.destroy();
        catalog.destroy();
    }
}

describe('Comment tags', () => {
    it('exposes every tag without interpreting it', () => {
        const text = [
            '-- @param Sales',
            '-- per région',
            '/* @board width=6 */',
            '',
            '-- plain comment',
            'select 1;',
        ].join('\n');
        const tags = withParsed(text, (parsed, bytes) => dashql.readCommentTags(parsed, bytes));
        expect(tags.map(tag => [tag.name, tag.text])).toEqual([
            ['param', 'Sales\nper région'],
            ['board', 'width=6'],
        ]);
        // The spans are byte offsets of the whole block
        const bytes = encoder.encode(text);
        const first = new TextDecoder().decode(bytes.subarray(tags[0].offset, tags[0].offset + tags[0].length));
        expect(first).toEqual('-- @param Sales\n-- per région');
    });
});
