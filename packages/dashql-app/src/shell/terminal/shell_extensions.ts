import type { DashQL, ExtensionSource } from '@akohn/dashql';
import type { EmbeddedExtension, EmbeddedExtensionArtifact } from '@akohn/dashql/platform/embedded_database';
import type { DashQLShellCommand } from './api.js';

/// The extensions of the session of the statements of the shell
export interface ExtensionCommandDependencies {
    /// Reads the arguments of the command
    core: Pick<DashQL, 'parseExtensionCommand'>;
    installed(): readonly EmbeddedExtension[];
    /// Find the component that the source of an install names
    resolve(source: ExtensionSource, signal?: AbortSignal): Promise<EmbeddedExtensionArtifact>;
    /// Create the functions of a component, which may send HTTP requests to the allowed origins. `onProgress` gets the
    /// count of those that are there so far.
    install(artifact: EmbeddedExtensionArtifact, allowedOrigins: readonly string[], signal?: AbortSignal, onProgress?: (functions: number) => void): Promise<EmbeddedExtension>;
    drop(name: string, signal?: AbortSignal): Promise<void>;
}

/// The names of the functions of an extension
function functionNames(extension: EmbeddedExtension): string {
    return extension.functions.map(fn => fn.name).join(', ');
}

/// What an install prints: the extension, the digest of a component that no index pins, the origins that it may send
/// requests to, and the functions as the engine declared them, one per line
function installed(extension: EmbeddedExtension, allowedOrigins: readonly string[]): string {
    return [
        `Installed ${extension.name} ${extension.version} (${extension.source})`,
        ...extension.source === 'url' || extension.source === 'file' ? [`SHA-256 ${extension.sha256}`] : [],
        ...allowedOrigins.length > 0 ? [`Allowed origins: ${allowedOrigins.join(', ')}`] : [],
        ...extension.functions.map(fn => `  ${fn.name}(${fn.arguments}) RETURNS ${fn.returns}`),
    ].join('\n');
}

/// `\extension` lists the extensions of the session of the shell, `\extension install` installs one for its statements,
/// by its name in the community registry, from a directory of builds, by the URL of a component or from a mounted file,
/// `\extension drop <name>` drops one. The core reads the arguments, see docs/design/extensions.md.
export function createExtensionCommand(dependencies: ExtensionCommandDependencies): DashQLShellCommand {
    const checkNotInstalled = (name: string) => {
        if (dependencies.installed().some(extension => extension.name === name)) {
            throw new Error(`${name} is already installed; drop it first with \\extension drop ${name}`);
        }
    };
    return [
        'extension',
        'List the extensions of the session, install or drop one',
        async (args, context) => {
            const command = dependencies.core.parseExtensionCommand(args);
            switch (command.kind) {
                case 'list': {
                    const extensions = dependencies.installed();
                    if (extensions.length === 0) return 'No extensions installed';
                    const width = (column: (extension: EmbeddedExtension) => string) =>
                        Math.max(...extensions.map(extension => column(extension).length)) + 2;
                    const names = width(extension => extension.name);
                    const sources = width(extension => extension.source);
                    const versions = width(extension => extension.version);
                    return extensions
                        .map(extension => extension.name.padEnd(names)
                            + extension.source.padEnd(sources)
                            + extension.version.padEnd(versions)
                            + functionNames(extension))
                        .join('\n');
                }
                case 'install': {
                    const { source, allowedOrigins } = command;
                    // A build of an index has a name before its download, the others have one in their manifest
                    if (source.kind === 'directory') checkNotInstalled(source.directory.name);
                    context.onProgress?.(`Installing ${args[1]}`);
                    const artifact = await dependencies.resolve(source, context.signal);
                    checkNotInstalled(artifact.name);
                    const onProgress = (functions: number) =>
                        context.onProgress?.(`Installing ${args[1]} [${functions}/${artifact.functionNames.length} functions]`);
                    onProgress(0);
                    return installed(await dependencies.install(artifact, allowedOrigins, context.signal, onProgress), allowedOrigins);
                }
                case 'drop':
                    await dependencies.drop(command.name, context.signal);
                    return `Dropped ${command.name}`;
            }
        },
    ];
}
