import type { EmbeddedExtension, EmbeddedExtensionChannel } from '@akohn/dashql/platform/embedded_database';
import type { DashQLShellCommand } from './api.js';

/// The extensions of the session of the statements of the shell
export interface ExtensionCommandDependencies {
    installed(): readonly EmbeddedExtension[];
    install(name: string, channel: EmbeddedExtensionChannel, signal?: AbortSignal): Promise<EmbeddedExtension>;
    drop(name: string, signal?: AbortSignal): Promise<void>;
}

const USAGE = 'usage: .extension [install <name> [release|main] | drop <name>]';
const CHANNELS: readonly string[] = ['release', 'main'];

/// The names of the functions of an extension
function functionNames(extension: EmbeddedExtension): string {
    return extension.functions.map(fn => fn.name).join(', ');
}

/// The functions of an extension as the engine declared them, one per line
function functionDeclarations(extension: EmbeddedExtension): string {
    return extension.functions.map(fn => `  ${fn.name}(${fn.arguments}) RETURNS ${fn.returns}`).join('\n');
}

/// `.extension` lists the extensions of the session of the shell, `.extension install <name>` installs a community
/// extension for its statements, the newest compatible build of its releases or of its branch main, and replaces another
/// build of it, `.extension drop <name>` drops one.
export function createExtensionCommand(dependencies: ExtensionCommandDependencies): DashQLShellCommand {
    return [
        'extension',
        'List the extensions of the session, install or drop one',
        async ([action, name, channel, ...rest], context) => {
            if (action == null) {
                const extensions = dependencies.installed();
                if (extensions.length === 0) return 'No extensions installed';
                const width = (column: (extension: EmbeddedExtension) => string) =>
                    Math.max(...extensions.map(extension => column(extension).length)) + 2;
                const names = width(extension => extension.name);
                const channels = width(extension => extension.channel);
                const versions = width(extension => extension.version);
                return extensions
                    .map(extension => extension.name.padEnd(names)
                        + extension.channel.padEnd(channels)
                        + extension.version.padEnd(versions)
                        + functionNames(extension))
                    .join('\n');
            }
            if (action === 'install' && name != null && rest.length === 0 && (channel == null || CHANNELS.includes(channel))) {
                context.onProgress?.(`Installing ${name}`);
                const extension = await dependencies.install(name, (channel ?? 'release') as EmbeddedExtensionChannel, context.signal);
                return `Installed ${extension.name} ${extension.version} (${extension.channel})\n${functionDeclarations(extension)}`;
            }
            if (action === 'drop' && name != null && channel == null) {
                await dependencies.drop(name, context.signal);
                return `Dropped ${name}`;
            }
            throw new Error(USAGE);
        },
    ];
}
