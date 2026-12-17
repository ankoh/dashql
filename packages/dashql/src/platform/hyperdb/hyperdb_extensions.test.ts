import { describe, expect, it } from 'vitest';

import { extensionFunctionSignature } from './hyperdb_extensions.js';

describe('extensionFunctionSignature', () => {
    it('names the parameters with their types as DROP FUNCTION does', () => {
        expect(extensionFunctionSignature({
            name: 'convert',
            kind: 'scalar',
            description: '',
            parameters: [
                { name: 'flag', kind: 'scalar', type: { name: 'bool' } },
                { name: 'ratio', kind: 'scalar', type: { name: 'float' } },
                { name: 'code', kind: 'scalar', type: { name: 'varchar', length: 20 } },
                { name: 'letter', kind: 'scalar', type: { name: 'char1' } },
                { name: 'amount', kind: 'scalar', type: { name: 'bignumeric', precision: 38, scale: 2 } },
                { name: 'tags', kind: 'scalar', type: { name: 'array', element: { name: 'varchar' } } },
                { name: 'at', kind: 'scalar', type: { name: 'timestamptz' }, optional: true },
            ],
            returns: { name: 'json' },
        })).toBe('"convert"("flag" boolean, "ratio" real, "code" varchar(20), "letter" char(1), "amount" numeric(38,2), '
            + '"tags" varchar[], "at" timestamptz)');
    });

    it('names tables, references and locations by their kinds', () => {
        expect(extensionFunctionSignature({
            name: 'join_remote',
            kind: 'table',
            description: '',
            parameters: [
                { name: 'input', kind: 'table_input' },
                { name: 'target', kind: 'table_reference' },
                { name: 'source', kind: 'external_source' },
            ],
        })).toBe('"join_remote"("input" TABLE, CONSTREF "target" TABLE, "source" LOCATION)');
    });

    it('rejects types that Hyper does not declare', () => {
        expect(() => extensionFunctionSignature({
            name: 'f',
            kind: 'scalar',
            description: '',
            parameters: [{ name: 'x', kind: 'scalar', type: { name: 'struct' } }],
        })).toThrow('Unsupported type of an extension: struct');
    });
});
