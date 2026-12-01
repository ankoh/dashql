import * as dashql from './index.js';

import { loadCoreWasm } from './testing/test_fixture.js';

// PRNGs taken from here: https://stackoverflow.com/questions/521295/seeding-the-random-number-generator-in-javascript

function cyrb128(v: number) {
    let h1 = 1779033703,
        h2 = 3144134277,
        h3 = 1013904242,
        h4 = 2773480762;
    h1 = h2 ^ Math.imul(h1 ^ v, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ v, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ v, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ v, 2716044179);
    h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
    h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
    h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
    h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
    return [(h1 ^ h2 ^ h3 ^ h4) >>> 0, (h2 ^ h1) >>> 0, (h3 ^ h1) >>> 0, (h4 ^ h1) >>> 0];
}

function xoshiro128ss(a: number, b: number, c: number, d: number) {
    return () => {
        const t = b << 9;
        let r = b * 5;
        r = ((r << 7) | (r >>> 25)) * 9;
        c ^= a;
        d ^= b;
        b ^= c;
        a ^= d;
        c ^= t;
        d = (d << 11) | (d >>> 21);
        return (r >>> 0) / 4294967296;
    };
}

let dql: dashql.DashQL | null = null;
beforeAll(async () => {
    const wasmBinary = await loadCoreWasm();
    dql = await dashql.DashQL.create({ wasmBinary });
    expect(dql).not.toBeNull();
});
afterEach(async () => {
    dql!.resetUnsafe();
});

/// A type of an interaction
enum ScriptInteractionType {
    Insert,
    Remove,
}
/// A single user interaction
class ScriptInteraction {
    /// The foundations operation tyep
    type: ScriptInteractionType;
    /// The begin of the operation
    begin: number;
    /// The operation size
    count: number;

    constructor(type: ScriptInteractionType, begin: number, count: number) {
        this.type = type;
        this.begin = begin;
        this.count = count;
    }

    /// Apply the foundations operation to a string buffer
    public applyToText(buffer: string, data: string): string {
        switch (this.type) {
            case ScriptInteractionType.Insert:
                return buffer.substring(0, this.begin) + data.substring(0, this.count) + buffer.substring(this.begin);
            case ScriptInteractionType.Remove:
                return buffer.substring(0, this.begin) + buffer.substring(this.begin + this.count);
        }
    }
    /// Apply the foundations operation to a rope
    public applyToScript(script: dashql.DashQLScript, data: string) {
        switch (this.type) {
            case ScriptInteractionType.Insert:
                script.insertTextAt(this.begin, data.substring(0, this.count));
                break;
            case ScriptInteractionType.Remove:
                script.eraseTextRange(this.begin, this.count);
                break;
        }
    }
    /// Print the interaction as string
    public toString() {
        const name = this.type == ScriptInteractionType.Insert ? 'insert' : 'remove';
        return name + '(' + this.begin + ',' + this.count + ')';
    }
}

class ScriptInteractionGenerator {
    /// The seeded data generator
    rng: () => number;
    /// The current data source
    dataSource: string;
    /// The current buffer size
    currentBufferSize: number;

    private rand() {
        return Math.floor(this.rng() * 0xffffffff);
    }

    /// Constructor
    private constructor(seedNumber: number, maxBytes: number) {
        const seed = cyrb128(seedNumber);
        this.currentBufferSize = 0;
        this.dataSource = '';
        this.rng = xoshiro128ss(seed[0], seed[1], seed[2], seed[3]);
        for (let i = 0; i < maxBytes; ++i) {
            this.dataSource += String.fromCharCode(48 + (this.rand() % (57 - 48)));
        }
    }
    /// Generate the next edit
    private generateOne(): ScriptInteraction {
        const begin = this.currentBufferSize == 0 ? 0 : this.rand() % this.currentBufferSize;
        console.assert(begin <= this.currentBufferSize);
        if ((this.rand() & 0b1) == 0) {
            const count = this.rand() % this.dataSource.length;
            this.currentBufferSize += count;
            return new ScriptInteraction(ScriptInteractionType.Insert, begin, count);
        } else {
            const end = begin + (begin == this.currentBufferSize ? 0 : this.rand() % (this.currentBufferSize - begin));
            console.assert(end - begin <= this.currentBufferSize);
            this.currentBufferSize -= end - begin;
            return new ScriptInteraction(ScriptInteractionType.Remove, begin, end - begin);
        }
    }

    /// Generate multiple foundations operations
    public static generateMany(seed: number, n: number, maxBytes: number): [ScriptInteraction[], string] {
        const gen = new ScriptInteractionGenerator(seed, maxBytes);
        const out: ScriptInteraction[] = [];
        for (let i = 0; i < n; ++i) {
            out.push(gen.generateOne());
        }
        return [out, gen.dataSource];
    }
}

describe('DashQL editing fuzzer', () => {
    for (let seed = 0; seed < 100; ++seed) {
        it(`script editing sequence, seed=${seed}`, () => {
            const [ops, dataSource] = ScriptInteractionGenerator.generateMany(seed, 100, 100);
            const catalog = dql!.createCatalog();
            const script = dql!.createScript(catalog);
            let expected = '';
            for (let i = 0; i < ops.length; ++i) {
                expected = ops[i].applyToText(expected, dataSource);
                ops[i].applyToScript(script, dataSource);
                const have = script.toString();
                expect(have).toEqual(expected);
            }
            script.destroy();
            catalog.destroy();
        });
    }
});
