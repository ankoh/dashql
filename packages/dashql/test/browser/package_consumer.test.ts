import { DashQL } from '@akohn/dashql';
import { createBatchWorker } from '@akohn/dashql/browser-worker';
import wasmUrl from '@akohn/dashql/wasm?url';
import { describe, expect, it } from 'vitest';

const request: Parameters<DashQL['processBatch']>[0] = {
    scripts: [{ id: 'consumer', text: 'select 42;', outputs: ['scanned', 'parsed', 'analyzed'] }],
};

function checkResult(result: ReturnType<DashQL['processBatch']>): void {
    expect(result.scripts).toHaveLength(1);
    expect(result.scripts[0].id).toBe('consumer');
    expect(result.scripts[0].failure).toBeUndefined();
    for (const output of ['scanned', 'parsed', 'analyzed'] as const) {
        expect(result.scripts[0][output]).toBeInstanceOf(Uint8Array);
        expect(result.scripts[0][output]!.byteLength).toBeGreaterThan(0);
    }
}

async function loadWasm(): Promise<Uint8Array> {
    const response = await fetch(wasmUrl);
    expect(response.ok).toBe(true);
    return new Uint8Array(await response.arrayBuffer());
}

describe('Published browser consumer', () => {
    it('initializes the unmodified factory with wasmBinary', async () => {
        const core = await DashQL.create({ wasmBinary: await loadWasm() });
        try {
            checkResult(core.processBatch(request));
        } finally {
            core.resetUnsafe();
        }
    });

    // The page instantiates the module of the bundled package once, with the options of the first create of the file,
    // so a create without options here would load nothing. The worker loads in a realm of its own: it fetches the Wasm
    // that the package emitted next to its glue, the page's core is the reference of its results.
    it('fetches the emitted Wasm in the compiled browser-worker entry and processes batches there', async () => {
        const worker = createBatchWorker();
        const core = await DashQL.create({ wasmBinary: await loadWasm() });
        try {
            await worker.initialize();
            expect(worker.isInitialized).toBe(true);
            const result = await worker.processBatch(request);
            checkResult(result);
            expect(result).toEqual(core.processBatch(request));
        } finally {
            worker.dispose();
            core.resetUnsafe();
        }
        expect(worker.isClosed).toBe(true);
    });
});
