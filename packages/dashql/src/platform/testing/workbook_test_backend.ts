import type * as core from '../../core/index.js';
import type {
    AppSettings,
    ConnectionEntry,
    ConnectionParams,
    DataFile,
    WorkbookData,
    WorkbookEntry,
    ScriptData,
} from '../storage/storage_backend.js';

/// The storage of a runtime in memory, a test reads and seeds its maps
export class WorkbookTestBackend implements core.RuntimeStorage {
    readonly workbooks = new Map<string, WorkbookData>();
    readonly scripts = new Map<string, Map<string, string>>();
    readonly data = new Map<string, Map<string, Uint8Array>>();
    /// The modification times of the data files, a counter that every save advances
    private readonly dataModified = new Map<string, number>();
    private dataClock = 0;
    readonly calls: string[] = [];
    appSettings: AppSettings | null = null;
    /// The connections of the manifest, undefined before the connections were migrated
    connections: ConnectionEntry[] | undefined = undefined;
    /// The files of the connections, keyed by `<connectionId>/<fileName>`
    readonly connectionFiles = new Map<string, string>();

    async listWorkbooks(): Promise<WorkbookEntry[]> { return [...this.workbooks.keys()].map(path => ({ path })); }
    async loadAppSettings(): Promise<AppSettings | null> { return this.appSettings; }
    async saveAppSettings(settings: AppSettings): Promise<void> { this.appSettings = settings; }
    ownsConnections(): boolean { return true; }
    async loadManifestConnections(): Promise<ConnectionEntry[] | null> {
        return this.connections ? structuredClone(this.connections) : null;
    }
    async updateConnections(update: (connections: ConnectionEntry[] | null) => ConnectionEntry[] | null): Promise<void> {
        const next = update(await this.loadManifestConnections());
        if (next != null) {
            this.calls.push('connections');
            this.connections = next;
        }
    }
    async loadConnectionFile(connectionId: string, fileName: string): Promise<string | null> {
        return this.connectionFiles.get(`${connectionId}/${fileName}`) ?? null;
    }
    async saveConnectionFile(connectionId: string, fileName: string, text: string): Promise<void> {
        this.calls.push(`connection-file:${connectionId}/${fileName}`);
        this.connectionFiles.set(`${connectionId}/${fileName}`, text);
    }
    async deleteConnectionFiles(connectionId: string): Promise<void> {
        for (const key of [...this.connectionFiles.keys()]) {
            if (key.startsWith(`${connectionId}/`)) this.connectionFiles.delete(key);
        }
    }
    async loadWorkbook(workbookId: string): Promise<WorkbookData> {
        const workbook = this.workbooks.get(workbookId);
        if (!workbook) throw new Error(`No workbook ${workbookId}`);
        return workbook;
    }
    async saveWorkbook(workbookId: string, data: WorkbookData): Promise<void> {
        this.calls.push(`manifest:${workbookId}`);
        this.workbooks.set(workbookId, data);
    }
    async deleteWorkbook(workbookId: string): Promise<void> {
        this.calls.push(`delete-workbook:${workbookId}`);
        this.workbooks.delete(workbookId);
        this.scripts.delete(workbookId);
        this.data.delete(workbookId);
    }
    async deleteWorkbookFiles(workbookId: string): Promise<void> { await this.deleteWorkbook(workbookId); }
    async upsertWorkbookEntry(_entry: WorkbookEntry): Promise<void> { throw new Error('the storage in memory has no workbook tree'); }
    async registerNativeWorkbook(_dir: string, _workbookId: string): Promise<void> { throw new Error('the storage in memory has no native workbooks'); }
    async loadGitignore(_workbookId: string): Promise<string | null> { return null; }
    async saveGitignore(_workbookId: string, _text: string): Promise<void> { }
    async loadScripts(workbookId: string): Promise<ScriptData[]> {
        return [...(this.scripts.get(workbookId) ?? new Map())]
            .map(([name, sql]) => ({ name, sql }))
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    }
    async saveScript(workbookId: string, scriptName: string, sql: string): Promise<void> {
        this.calls.push(`write:${workbookId}/${scriptName}=${sql}`);
        const scripts = this.scripts.get(workbookId) ?? new Map<string, string>();
        scripts.set(scriptName, sql);
        this.scripts.set(workbookId, scripts);
    }
    async deleteScript(workbookId: string, scriptName: string): Promise<void> {
        this.calls.push(`delete:${workbookId}/${scriptName}`);
        this.scripts.get(workbookId)?.delete(scriptName);
    }
    async renameScript(workbookId: string, oldScriptName: string, newScriptName: string): Promise<void> {
        this.calls.push(`rename:${workbookId}/${oldScriptName}->${newScriptName}`);
        const scripts = this.scripts.get(workbookId);
        if (!scripts?.has(oldScriptName)) return;
        const sql = scripts.get(oldScriptName)!;
        scripts.delete(oldScriptName);
        scripts.set(newScriptName, sql);
    }
    async listAttachments(workbookId: string): Promise<string[]> { return (await this.listDataFiles(workbookId)).map(file => file.name); }
    async listDataFiles(workbookId: string): Promise<DataFile[]> {
        return [...(this.data.get(workbookId) ?? new Map<string, Uint8Array>())]
            .map(([name, bytes]) => ({ name, sizeBytes: bytes.byteLength, mtimeMs: this.dataModified.get(`${workbookId}/${name}`) ?? 0 }))
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    }
    async loadDataFile(workbookId: string, name: string): Promise<Uint8Array> {
        const bytes = this.data.get(workbookId)?.get(name);
        if (!bytes) throw new Error(`Data file not found: ${name}`);
        return bytes.slice();
    }
    async saveDataFile(workbookId: string, name: string, content: Uint8Array | Blob): Promise<void> {
        const data = this.data.get(workbookId) ?? new Map<string, Uint8Array>();
        const bytes = content instanceof Blob ? new Uint8Array(await content.arrayBuffer()) : content;
        data.set(name, bytes.slice());
        this.data.set(workbookId, data);
        this.dataModified.set(`${workbookId}/${name}`, ++this.dataClock);
    }
    async deleteDataFile(workbookId: string, name: string): Promise<void> {
        this.data.get(workbookId)?.delete(name);
    }
    async renameDataFile(workbookId: string, oldName: string, newName: string): Promise<void> {
        const data = this.data.get(workbookId);
        if (!data?.has(oldName) || oldName === newName) return;
        data.set(newName, data.get(oldName)!);
        data.delete(oldName);
    }
}

export const TEST_WORKBOOK_ID = '11111111-2222-4333-8444-555555555555';
export const TEST_CONNECTION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

export function testWorkbook(overrides: Partial<WorkbookData> = {}): WorkbookData {
    return {
        // The current version of the schema of the workbook file, a test of the storage of the app checks it against the core
        formatVersion: 11,
        workbookId: TEST_WORKBOOK_ID,
        name: 'V2 Workbook',
        connections: [{ connectionId: TEST_CONNECTION_ID, params: { hyper: {} } as ConnectionParams }],
        scripts: [],
        attachments: [],
        metadata: {},
        ...overrides,
    };
}

/// The storage in memory under the name that `catalog_updates.integration.test.ts` creates it with
export class WorkbookTestRegistry extends WorkbookTestBackend {
    constructor(_core: core.DashQL) {
        super();
    }
}
