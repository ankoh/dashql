import { DashQL, type ExtensionSource } from '@akohn/dashql';
import type { EmbeddedExtension, EmbeddedExtensionArtifact } from '@akohn/dashql/platform/embedded_database';
import { createExtensionCommand, type ExtensionCommandDependencies } from './shell_extensions.js';

declare const DASHQL_PRECOMPILED: Promise<Uint8Array>;

const DIGEST = '18367b5fed831a66f6453bcf6613b712d147c32925fe0f162609259744103942';
const TPCH: EmbeddedExtension = {
    name: 'tpch',
    source: 'main',
    version: '0.0.1',
    sha256: DIGEST,
    functions: [
        { name: 'tpch_nation', arguments: '"sf" double precision, "step" integer DEFAULT NULL', returns: 'TABLE', signature: '"tpch_nation"("sf" double precision, "step" integer)' },
        { name: 'tpch_region', arguments: '"sf" double precision', returns: 'TABLE', signature: '"tpch_region"("sf" double precision)' },
    ],
};
const EXCEL: EmbeddedExtension = {
    name: 'excel',
    source: 'release',
    version: '0.1.0',
    sha256: DIGEST,
    functions: [{ name: 'read_xlsx', arguments: '"path" varchar', returns: 'TABLE', signature: '"read_xlsx"("path" varchar)' }],
};

/// The component of tpch
function artifact(source: EmbeddedExtensionArtifact['source']): EmbeddedExtensionArtifact {
    return { name: TPCH.name, version: TPCH.version, sha256: DIGEST, source, functionNames: TPCH.functions.map(fn => fn.name), file: new Blob() };
}

describe('shell extension command', () => {
    let core: DashQL;
    beforeAll(async () => {
        core = await DashQL.create({ wasmBinary: await DASHQL_PRECOMPILED });
    });

    function dependencies(installed: EmbeddedExtension[] = []): ExtensionCommandDependencies {
        return {
            core,
            installed: vi.fn(() => installed),
            resolve: vi.fn(async (source: ExtensionSource) => artifact(source.kind === 'directory' ? source.directory.channel : source.kind)),
            install: vi.fn(async (artifact: EmbeddedExtensionArtifact) => ({ ...TPCH, source: artifact.source })),
            drop: vi.fn().mockResolvedValue(undefined),
        };
    }

    it('lists the extensions of the session', async () => {
        await expect(createExtensionCommand(dependencies())[2]([], {})).resolves.toBe('No extensions installed');
        await expect(createExtensionCommand(dependencies([TPCH, EXCEL]))[2]([], {})).resolves
            .toBe(`tpch   main     0.0.1  tpch_nation, tpch_region
excel  release  0.1.0  read_xlsx`);
    });

    it('installs the releases of an extension by default', async () => {
        const deps = dependencies();
        const signal = new AbortController().signal;

        await expect(createExtensionCommand(deps)[2](['install', 'tpch'], { signal })).resolves
            .toBe(`Installed tpch 0.0.1 (release)
  tpch_nation("sf" double precision, "step" integer DEFAULT NULL) RETURNS TABLE
  tpch_region("sf" double precision) RETURNS TABLE`);
        expect(deps.resolve).toHaveBeenCalledExactlyOnceWith({
            kind: 'directory',
            directory: {
                name: 'tpch',
                channel: 'release',
                url: 'https://extensions.dbdc.studio/extensions/tpch/',
                indexUrl: 'https://extensions.dbdc.studio/extensions/tpch/dbdcx-extension-versions.parquet',
                listUrl: 'https://extensions.dbdc.studio/dbdcx-extensions.parquet',
            },
        }, signal);
        expect(deps.install).toHaveBeenCalledExactlyOnceWith(artifact('release'), [], signal, expect.any(Function));
    });

    it('reports how many functions are installed', async () => {
        const deps = dependencies();
        deps.install = async (_artifact, _allowedOrigins, _signal, onProgress) => {
            onProgress?.(1);
            onProgress?.(2);
            return TPCH;
        };
        const messages: string[] = [];
        await createExtensionCommand(deps)[2](['install', 'tpch'], { onProgress: message => messages.push(message) });
        expect(messages).toEqual([
            'Installing tpch',
            'Installing tpch [0/2 functions]',
            'Installing tpch [1/2 functions]',
            'Installing tpch [2/2 functions]',
        ]);
    });

    it('installs the builds of main and those of a directory', async () => {
        const run = createExtensionCommand(dependencies())[2];

        await expect(run(['install', 'tpch', 'main'], {})).resolves.toContain('Installed tpch 0.0.1 (main)\n  tpch_nation');
        await expect(run(['install', 'https://example.org/tpch', 'main'], {})).resolves.toContain('Installed tpch 0.0.1 (main)\n  tpch_nation');
    });

    it('prints the digest of a component by its URL and of a file', async () => {
        const deps = dependencies();
        const run = createExtensionCommand(deps)[2];

        await expect(run(['install', 'https://example.org/x.wasm'], {})).resolves.toContain(`Installed tpch 0.0.1 (url)\nSHA-256 ${DIGEST}\n  tpch_nation`);
        expect(deps.resolve).toHaveBeenLastCalledWith({ kind: 'url', artifact: { url: 'https://example.org/x.wasm', sha256: null, size: null } }, undefined);
        await expect(run(['install', 'file:./x.wasm'], {})).resolves.toContain(`Installed tpch 0.0.1 (file)\nSHA-256 ${DIGEST}\n  tpch_nation`);
        expect(deps.resolve).toHaveBeenLastCalledWith({ kind: 'file', path: '/mnt/external/x.wasm' }, undefined);
    });

    it('lets an extension send requests to the origins of the install', async () => {
        const deps = dependencies();
        const run = createExtensionCommand(deps)[2];

        await expect(run(['install', 'tpch', '--allow-origin', 'https://a.example.org', '--allow-origin', 'https://b.example.org:8443'], {})).resolves
            .toContain('Installed tpch 0.0.1 (release)\nAllowed origins: https://a.example.org, https://b.example.org:8443\n  tpch_nation');
        expect(deps.install).toHaveBeenCalledExactlyOnceWith(
            artifact('release'), ['https://a.example.org', 'https://b.example.org:8443'], undefined, expect.any(Function));
    });

    it('does not replace an installed extension', async () => {
        const deps = dependencies([TPCH]);
        const run = createExtensionCommand(deps)[2];
        const message = 'tpch is already installed; drop it first with \\extension drop tpch';

        await expect(run(['install', 'tpch'], {})).rejects.toThrow(message);
        expect(deps.resolve).not.toHaveBeenCalled();
        // The component of a file has its name in its manifest
        await expect(run(['install', 'file:./x.wasm'], {})).rejects.toThrow(message);
        expect(deps.install).not.toHaveBeenCalled();
    });

    it('drops an extension', async () => {
        const deps = dependencies([TPCH]);

        await expect(createExtensionCommand(deps)[2](['drop', 'tpch'], {})).resolves.toBe('Dropped tpch');
        expect(deps.drop).toHaveBeenCalledExactlyOnceWith('tpch', undefined);
    });

    it('rejects other arguments with the answer of the core', async () => {
        const deps = dependencies();
        const run = createExtensionCommand(deps)[2];

        await expect(run(['available'], {})).rejects
            .toThrow('usage: \\extension [install <name> [release|main] | install <url> | install file:<path> | drop <name>]; --allow-origin');
        await expect(run(['install', 'x.wasm'], {})).rejects
            .toThrow('x.wasm is not an extension name; to install a local file, write file:x.wasm');
        expect(deps.resolve).not.toHaveBeenCalled();
        expect(deps.drop).not.toHaveBeenCalled();
    });
});
