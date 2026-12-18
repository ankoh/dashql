import type { EmbeddedComputeDatabase, ExternalDirectoryMode } from '@akohn/dashql/platform/embedded_database';
import { stringifyError, type LoggerLike } from '@akohn/dashql/platform/logger/logger';
import type { DashQLShellCommand } from './api.js';

const LOG_CTX = 'standalone_shell_files';
const FS_USAGE = 'usage: .fs';

export interface ShellFileListing {
    readonly path: string;
    readonly size?: number;
    readonly directoryMode?: ExternalDirectoryMode;
}

interface FileOperationOptions {
    readonly signal?: AbortSignal;
    readonly onProgress?: (message: string) => void;
}

export class ShellFileRegistry {
    /// The mounted files by their paths
    private readonly files = new Map<string, File>();
    /// The mounted directories by their paths
    private readonly directories = new Map<string, { handle: FileSystemDirectoryHandle; mode: ExternalDirectoryMode }>();
    private disposed = false;

    constructor(
        private readonly logger: LoggerLike,
        // The database that mounts the files and directories
        private readonly database: Pick<
            EmbeddedComputeDatabase,
            'registerExternalFile' | 'removeExternalFile' | 'registerExternalDirectory' | 'removeExternalDirectory'
        >,
    ) {}

    /// The mounted files and directories ordered by their paths
    listFiles(): readonly ShellFileListing[] {
        const files: ShellFileListing[] = [];
        for (const [path, { size }] of this.files) {
            files.push({ path, size });
        }
        for (const [path, { mode }] of this.directories) {
            files.push({ path, directoryMode: mode });
        }
        return files.sort((a, b) => a.path.localeCompare(b.path));
    }

    /// Read a mounted file, or a file in a mounted directory as it is on the disk now
    async readFile(path: string): Promise<File> {
        const file = this.files.get(path);
        if (file != null) return file;
        const mount = Array.from(this.directories.keys()).find(directory => path.startsWith(`${directory}/`));
        if (mount == null) throw new Error(`no file is mounted at ${path}, mount it with .fs`);
        const segments = path.slice(mount.length + 1).split('/');
        const name = segments.pop()!;
        try {
            let directory = this.directories.get(mount)!.handle;
            for (const segment of segments) directory = await directory.getDirectoryHandle(segment);
            return await (await directory.getFileHandle(name)).getFile();
        } catch (error) {
            throw new Error(`could not read ${path} (${stringifyError(error)})`, { cause: error });
        }
    }

    async mountFile(file: File, path?: string, options: FileOperationOptions = {}): Promise<string> {
        this.checkUsable();
        throwIfAborted(options.signal);

        const startedAt = Date.now();
        const name = file.name;
        this.logger.info('Mounting shell file', logDetails(file.name, undefined, file.size, 'register_external_file', startedAt), LOG_CTX);
        let mountedPath: string | null = null;
        try {
            options.onProgress?.(`Mounting ${name}`);
            mountedPath = await this.database.registerExternalFile(name, file, path, options.signal);
            if (this.disposed || options.signal?.aborted) {
                await this.database.removeExternalFile(mountedPath);
                throw options.signal?.reason ?? new DOMException('The operation was aborted', 'AbortError');
            }
            this.files.set(mountedPath, file);
            this.logger.info('Mounted shell file', logDetails(file.name, mountedPath, file.size, 'complete', startedAt), LOG_CTX);
            return mountedPath;
        } catch (error) {
            this.logger.error('Failed to mount shell file', {
                ...logDetails(file.name, mountedPath ?? undefined, file.size, 'register_external_file', startedAt),
                error: stringifyError(error),
                error_name: error instanceof Error ? error.name : undefined,
            }, LOG_CTX);
            throw error;
        }
    }

    async mountDirectory(
        handle: FileSystemDirectoryHandle,
        path: string | undefined,
        mode: ExternalDirectoryMode,
    ): Promise<string> {
        this.checkUsable();
        const startedAt = Date.now();
        this.logger.info('Mounting shell directory', logDetails(handle.name, undefined, undefined, 'register_external_directory', startedAt), LOG_CTX);
        let mountedPath: string | null = null;
        try {
            mountedPath = await this.database.registerExternalDirectory(handle, path, mode);
            if (this.disposed) {
                await this.database.removeExternalDirectory(mountedPath);
                throw new Error('shell file registry is disposed');
            }
            this.directories.set(mountedPath, { handle, mode });
            this.logger.info('Mounted shell directory', {
                ...logDetails(handle.name, mountedPath, undefined, 'complete', startedAt),
                mode,
            }, LOG_CTX);
            return mountedPath;
        } catch (error) {
            this.logger.error('Failed to mount shell directory', {
                ...logDetails(handle.name, mountedPath ?? undefined, undefined, 'register_external_directory', startedAt),
                mode,
                error: stringifyError(error),
                error_name: error instanceof Error ? error.name : undefined,
            }, LOG_CTX);
            throw error;
        }
    }

    async drop(path: string): Promise<boolean> {
        if (this.directories.has(path)) {
            await this.database.removeExternalDirectory(path);
            this.directories.delete(path);
            return true;
        }
        if (this.files.has(path)) {
            await this.database.removeExternalFile(path);
            this.files.delete(path);
            return true;
        }
        return false;
    }

    async dispose(): Promise<void> {
        if (this.disposed) return;
        this.disposed = true;
        for (const path of Array.from(this.files.keys())) {
            try {
                await this.database.removeExternalFile(path);
                this.files.delete(path);
            } catch (error) {
                this.logger.warn('Failed to unmount shell file during disposal', {
                    path,
                    error: stringifyError(error),
                }, LOG_CTX);
            }
        }
        for (const path of Array.from(this.directories.keys())) {
            try {
                await this.database.removeExternalDirectory(path);
                this.directories.delete(path);
            } catch (error) {
                this.logger.warn('Failed to unmount shell directory during disposal', {
                    path,
                    error: stringifyError(error),
                }, LOG_CTX);
            }
        }
    }

    private checkUsable(): void {
        if (this.disposed) throw new Error('shell file registry is disposed');
    }
}

export function createShellFilesCommand(
    requestMountDialog: (signal?: AbortSignal) => Promise<string | null>,
    requestFilesystemDialog: (signal?: AbortSignal) => Promise<void>,
): DashQLShellCommand {
    return [
        'fs',
        'Manage filesystem mounts',
        async (args, context) => {
            if (args.length === 0 || args[0] === 'ls') {
                if (args.length > 1) return FS_USAGE;
                await requestFilesystemDialog(context.signal);
                return;
            }
            if (args[0] === 'mount' || args[0] === 'mount-dir' || args[0] === 'mount-dir-rw') {
                if (args.length > 1) return FS_USAGE;
                return await requestMountDialog(context.signal) ?? undefined;
            }
            return FS_USAGE;
        },
    ];
}

function logDetails(
    sourcePath: string,
    targetPath: string | undefined,
    sizeBytes: number | undefined,
    stage: string,
    startedAt: number,
): Record<string, string | undefined> {
    return {
        source_path: sourcePath,
        target_path: targetPath,
        size_bytes: sizeBytes?.toString(),
        stage,
        elapsed_ms: (Date.now() - startedAt).toString(),
    };
}

export async function selectPlatformFiles(signal?: AbortSignal): Promise<readonly File[]> {
    return await new Promise((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = true;
        let settled = false;
        const finish = (files?: readonly File[], error?: unknown) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            input.remove();
            if (error != null) reject(error);
            else resolve(files ?? []);
        };
        const onAbort = () => finish(undefined, signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'));
        input.addEventListener('change', () => {
            finish(Array.from(input.files ?? []));
        }, { once: true });
        input.addEventListener('cancel', () => finish([]), { once: true });
        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        input.click();
    });
}

/// The folder that the user chose, null if the user closed the picker
export async function selectPlatformDirectory(mode: ExternalDirectoryMode): Promise<FileSystemDirectoryHandle | null> {
    const picker = (window as Window & typeof globalThis & {
        showDirectoryPicker?: (options: { mode: ExternalDirectoryMode }) => Promise<FileSystemDirectoryHandle>;
    }).showDirectoryPicker;
    if (picker == null) {
        throw new Error('folder mounting requires the File System Access API');
    }
    try {
        return await picker({ mode });
    } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return null;
        throw error;
    }
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}
