import type * as core from '../../core/index.js';
import { NativeWorkbookFolder } from './native_workbook_folder.js';
import type { ConnectionEntry } from './storage_backend.js';

const noConnections = () => new Error('the storage of a single folder keeps no connections');
const noWorkbookTree = () => new Error('the storage of a single folder registers no workbooks');

/// The storage of a runtime over a single native workbook folder, e.g. in Node (`createNodePlatform`), and the storage of
/// the folder that a workbook moves to. It has no workbook tree and no connections besides those in the workbook file.
export class NativeStorageBackend extends NativeWorkbookFolder implements core.RuntimeStorage {
    workbookFolder(_workbookId: string): NativeWorkbookFolder {
        return this;
    }

    async listAttachments(workbookId: string): Promise<string[]> {
        return (await this.listDataFiles(workbookId)).map(file => file.name);
    }

    /// The folder belongs to the user, its files stay
    async deleteWorkbook(_workbookId: string): Promise<void> { }

    ownsConnections(): boolean {
        return false;
    }

    async loadManifestConnections(): Promise<ConnectionEntry[] | null> {
        return null;
    }

    async updateConnections(_update: (connections: ConnectionEntry[] | null) => ConnectionEntry[] | null): Promise<void> {
        throw noConnections();
    }

    async loadConnectionFile(_connectionId: string, _fileName: string): Promise<string | null> {
        return null;
    }

    async saveConnectionFile(_connectionId: string, _fileName: string, _text: string): Promise<void> {
        throw noConnections();
    }

    async deleteConnectionFiles(_connectionId: string): Promise<void> {
        throw noConnections();
    }

    async listWorkbooks(): Promise<{ path: string }[]> {
        return [];
    }

    async upsertWorkbookEntry(_entry: unknown): Promise<void> {
        throw noWorkbookTree();
    }

    async deleteWorkbookFiles(_workbookId: string): Promise<void> {
        throw noWorkbookTree();
    }

    async registerNativeWorkbook(_dir: string, _workbookId: string): Promise<void> {
        throw noWorkbookTree();
    }
}
