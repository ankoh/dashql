// @vitest-environment node
import type { EmbeddedExtension } from '@akohn/dashql/platform/embedded_database';
import { createExtensionCommand, type ExtensionCommandDependencies } from './shell_extensions.js';

const TPCH: EmbeddedExtension = {
    name: 'tpch',
    channel: 'main',
    version: '0.0.1',
    commit: 'c',
    functions: [
        { name: 'tpch_nation', arguments: '"sf" double precision, "step" integer DEFAULT NULL', returns: 'TABLE', signature: '"tpch_nation"("sf" double precision, "step" integer)' },
        { name: 'tpch_region', arguments: '"sf" double precision', returns: 'TABLE', signature: '"tpch_region"("sf" double precision)' },
    ],
};
const EXCEL: EmbeddedExtension = {
    name: 'excel',
    channel: 'release',
    version: '0.1.0',
    commit: 'd',
    functions: [{ name: 'read_xlsx', arguments: '"path" varchar', returns: 'TABLE', signature: '"read_xlsx"("path" varchar)' }],
};

function dependencies(installed: EmbeddedExtension[] = []): ExtensionCommandDependencies {
    return {
        installed: vi.fn(() => installed),
        install: vi.fn().mockResolvedValue(TPCH),
        drop: vi.fn().mockResolvedValue(undefined),
    };
}

describe('shell extension command', () => {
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
            .toBe(`Installed tpch 0.0.1 (main)
  tpch_nation("sf" double precision, "step" integer DEFAULT NULL) RETURNS TABLE
  tpch_region("sf" double precision) RETURNS TABLE`);
        expect(deps.install).toHaveBeenCalledExactlyOnceWith('tpch', 'release', signal);
    });

    it('installs the builds of main', async () => {
        const deps = dependencies();

        await createExtensionCommand(deps)[2](['install', 'tpch', 'main'], {});
        expect(deps.install).toHaveBeenCalledExactlyOnceWith('tpch', 'main', undefined);
    });

    it('drops an extension', async () => {
        const deps = dependencies([TPCH]);

        await expect(createExtensionCommand(deps)[2](['drop', 'tpch'], {})).resolves.toBe('Dropped tpch');
        expect(deps.drop).toHaveBeenCalledExactlyOnceWith('tpch', undefined);
    });

    it('rejects other actions and arguments', async () => {
        const deps = dependencies();
        const run = (args: string[]) => createExtensionCommand(deps)[2](args, {});

        for (const args of [['available'], ['install'], ['install', 'tpch', 'nightly'], ['install', 'a', 'main', 'b'], ['drop'], ['drop', 'a', 'b']]) {
            await expect(run(args)).rejects.toThrow('usage: .extension');
        }
        expect(deps.install).not.toHaveBeenCalled();
        expect(deps.drop).not.toHaveBeenCalled();
    });
});
