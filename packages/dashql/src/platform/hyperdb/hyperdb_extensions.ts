import type { DashQL, ExtensionArtifact, ExtensionDirectory, ExtensionIndexRow, ExtensionSource } from '../../core/index.js';

import type { EmbeddedComputeDatabase, EmbeddedExtensionArtifact } from '../embedded_database.js';
import type { HttpClient } from '../http_client.js';
import { stringifyError } from '../logger/logger.js';
import { readParquetFile } from './hyperdb_parquet_read.js';

/// What finding an extension needs
export interface ExtensionResolver {
    /// The rules of the command, see docs/design/extensions.md
    core: DashQL;
    /// Reads the indexes of the builds, Parquet files
    database: Pick<EmbeddedComputeDatabase, 'connect' | 'registerExternalFile' | 'removeExternalFile'>;
    httpClient: HttpClient;
    /// Read a file that the shell mounted, by its absolute path
    readFile(path: string): Promise<Blob>;
}

/// Find the component that the source of an install names: download a build of an index or a component, or read a local
/// file. The core picks the build, checks the component and reads its name and version.
export async function resolveExtension(source: ExtensionSource, resolver: ExtensionResolver, abort?: AbortSignal): Promise<EmbeddedExtensionArtifact> {
    switch (source.kind) {
        case 'directory': {
            const artifact = await resolveBuild(source.directory, resolver, abort);
            return await identify(source.directory.channel, artifact, await downloadArtifact(artifact, resolver, abort), resolver.core);
        }
        case 'url':
            return await identify('url', source.artifact, await downloadArtifact(source.artifact, resolver, abort), resolver.core);
        case 'file':
            return await identify('file', null, await resolver.readFile(source.path), resolver.core);
    }
}

/// The build that the index of an extension offers
async function resolveBuild(directory: ExtensionDirectory, resolver: ExtensionResolver, abort?: AbortSignal): Promise<ExtensionArtifact> {
    const { core, database, httpClient } = resolver;
    const read = async (url: string, query: (path: string) => string) =>
        (await readParquetFile(database, await download(httpClient, url, abort), query)).toArray();
    let rows: ExtensionIndexRow[];
    try {
        rows = (await read(directory.indexUrl, path => core.extensionIndexQuery(directory, path))).map(row => row.toJSON() as ExtensionIndexRow);
    } catch (error) {
        abort?.throwIfAborted();
        const message = `could not read ${directory.indexUrl} (${stringifyError(error)})`;
        const { listUrl } = directory;
        if (listUrl == null) throw new Error(`${message}; to install a single build, link its .wasm file`, { cause: error });
        // The registry has no index of an extension that it doesn't know, say that instead of the failed download
        const known = await read(listUrl, path => core.extensionListQuery(directory, path)).then(found => found.length > 0, () => true);
        if (!known) throw new Error(`The registry has no extension ${directory.name}`, { cause: error });
        throw new Error(message, { cause: error });
    }
    return core.selectExtensionBuild(directory, rows);
}

async function download(httpClient: HttpClient, url: string, abort?: AbortSignal): Promise<Blob> {
    const response = await httpClient.fetch(url, { credentials: 'omit', signal: abort });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    return new Blob([await response.arrayBuffer()]);
}

async function downloadArtifact(artifact: ExtensionArtifact, resolver: ExtensionResolver, abort?: AbortSignal): Promise<Blob> {
    try {
        return await download(resolver.httpClient, artifact.url, abort);
    } catch (error) {
        abort?.throwIfAborted();
        throw new Error(`could not download ${artifact.url} (${stringifyError(error)})`, { cause: error });
    }
}

async function identify(
    source: EmbeddedExtensionArtifact['source'],
    expected: ExtensionArtifact | null,
    file: Blob,
    core: DashQL,
): Promise<EmbeddedExtensionArtifact> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    return { ...core.identifyExtension(expected, sha256, bytes), source, sha256, file };
}
