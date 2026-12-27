import type { DriveBackend, DriveFile } from '../drive_backend.js';
import { GOOGLE_DRIVE_CHANNEL, GOOGLE_DRIVE_PAGE, type GoogleDriveAppMessage, type GoogleDrivePageMessage } from './google_drive_messages.js';

/// The client of DashQL at Google, from static/config.json. None of it is a secret.
export interface GoogleDriveConfig {
    /// The id of the OAuth client, its redirect URI is gdrive.html of the origin
    clientId: string;
    /// An API key for the picker, if Google asks for one
    apiKey?: string;
}

const API = 'https://www.googleapis.com';
/// The files that DashQL created or that the user picked for it, nothing else
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
/// The checksum names the content. Unlike `version`, it stays when somebody shares or renames the file.
const FIELDS = 'id,name,md5Checksum,webViewLink,trashed,capabilities(canEdit)';
const POPUP_FEATURES = 'width=1100,height=750';
/// A token that expires during a save is too short
const TOKEN_MARGIN_MS = 60_000;

interface FileResource {
    id: string;
    name: string;
    md5Checksum?: string;
    webViewLink?: string;
    trashed?: boolean;
    capabilities?: { canEdit?: boolean };
}

function driveFileOf(resource: FileResource): DriveFile {
    // A Google document has no content that could be a `.dashql` file
    if (resource.md5Checksum == null) throw new Error(`${resource.name} is no .dashql file`);
    return {
        id: resource.id,
        name: resource.name,
        revision: resource.md5Checksum,
        writable: resource.capabilities?.canEdit ?? false,
        webUrl: resource.webViewLink ?? null,
    };
}

/// Google Drive over its web API. The access token lives in memory for an hour, it is neither stored nor logged; Google
/// gives a page without a server no other one.
export class GoogleDriveBackend implements DriveBackend {
    readonly id = 'google';
    readonly displayName = 'Google Drive';
    private token: { value: string; expiresAt: number } | null = null;

    constructor(private readonly config: GoogleDriveConfig) {}

    get signedIn(): boolean {
        return this.token != null && this.token.expiresAt - TOKEN_MARGIN_MS > Date.now();
    }

    async signIn(signal: AbortSignal, options: { chooseAccount?: boolean } = {}): Promise<void> {
        const chooseAccount = options.chooseAccount ?? false;
        if (this.signedIn && !chooseAccount) return;
        await this.openPopup(signal, chooseAccount, null);
    }

    async pickFile(signal: AbortSignal, fileId?: string): Promise<string | null> {
        return await this.openPopup(signal, false, { fileId: fileId ?? null });
    }

    /// Open the popup: the login if there is no token or the account changes, then the picker if asked for
    private openPopup(signal: AbortSignal, chooseAccount: boolean, pick: { fileId: string | null } | null): Promise<string | null> {
        const flow = crypto.randomUUID();
        const page = new URL(GOOGLE_DRIVE_PAGE, window.location.origin);
        const login = chooseAccount || !this.signedIn;
        let url = page;
        if (login) {
            url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
            url.search = new URLSearchParams({
                client_id: this.config.clientId,
                redirect_uri: page.toString(),
                response_type: 'token',
                scope: SCOPE,
                state: flow,
                ...(chooseAccount ? { prompt: 'select_account' } : {}),
            }).toString();
        } else {
            url.hash = new URLSearchParams({ state: flow }).toString();
        }
        const channel = new BroadcastChannel(GOOGLE_DRIVE_CHANNEL);
        const send = (message: GoogleDriveAppMessage) => channel.postMessage(message);
        // An abort after the popup is done has nothing to close
        let abort = () => {};
        return new Promise<string | null>((resolve, reject) => {
            abort = () => {
                send({ kind: 'close', flow });
                reject(signal.reason);
            };
            signal.throwIfAborted();
            signal.addEventListener('abort', abort, { once: true });
            channel.onmessage = ({ data }: MessageEvent<GoogleDrivePageMessage>) => {
                if (data.flow !== flow) return;
                if (data.error != null) {
                    send({ kind: 'close', flow });
                    reject(new Error(data.error === 'access_denied' ? 'The login was cancelled' : data.error));
                } else if (data.kind === 'picked') {
                    resolve(data.fileId);
                } else if (data.kind === 'opened') {
                    if (login) {
                        if (data.accessToken == null) {
                            reject(new Error('Google returned no access token'));
                            return;
                        }
                        this.token = { value: data.accessToken, expiresAt: Date.now() + data.expiresInSeconds * 1000 };
                    }
                    if (pick == null) {
                        send({ kind: 'close', flow });
                        resolve(null);
                    } else {
                        send({
                            kind: 'pick',
                            flow,
                            accessToken: this.token!.value,
                            // The client id starts with the number of its project
                            appId: this.config.clientId.split('-', 1)[0],
                            apiKey: this.config.apiKey ?? null,
                            fileId: pick.fileId,
                        });
                    }
                }
            };
            if (window.open(url, '_blank', POPUP_FEATURES) == null) reject(new Error('The browser blocked the window of Google'));
        }).finally(() => {
            signal.removeEventListener('abort', abort);
            channel.close();
        });
    }

    async getFile(fileId: string, signal: AbortSignal): Promise<DriveFile | null> {
        const response = await this.request(this.fileUrl(fileId, { fields: FIELDS }), { signal });
        // Drive also answers 404 for a file that exists but that DashQL may not see
        if (response.status === 404) return null;
        const resource = await this.readJson(response);
        return resource.trashed ? null : driveFileOf(resource);
    }

    async readFile(fileId: string, signal: AbortSignal): Promise<Blob> {
        const response = await this.request(this.fileUrl(fileId, { alt: 'media' }), { signal });
        if (!response.ok) throw await this.errorOf(response);
        return await response.blob();
    }

    async createFile(name: string, content: Blob, signal: AbortSignal): Promise<DriveFile> {
        return await this.upload('POST', '/upload/drive/v3/files', { name, mimeType: 'application/octet-stream' }, content, signal);
    }

    async updateFile(fileId: string, content: Blob, signal: AbortSignal): Promise<DriveFile> {
        return await this.upload('PATCH', `/upload/drive/v3/files/${encodeURIComponent(fileId)}`, {}, content, signal);
    }

    /// Upload a content of any size: the first request opens an upload, its answer names the URL that takes the bytes
    private async upload(method: string, path: string, metadata: object, content: Blob, signal: AbortSignal): Promise<DriveFile> {
        const url = new URL(path, API);
        url.search = new URLSearchParams({ uploadType: 'resumable', supportsAllDrives: 'true', fields: FIELDS }).toString();
        const opened = await this.request(url, {
            method,
            signal,
            headers: { 'Content-Type': 'application/json; charset=UTF-8' },
            body: JSON.stringify(metadata),
        });
        if (!opened.ok) throw await this.errorOf(opened);
        const target = opened.headers.get('Location');
        if (target == null) throw new Error('Google Drive opened no upload');
        return driveFileOf(await this.readJson(await this.request(new URL(target), { method: 'PUT', signal, body: content })));
    }

    private fileUrl(fileId: string, params: Record<string, string>): URL {
        const url = new URL(`/drive/v3/files/${encodeURIComponent(fileId)}`, API);
        url.search = new URLSearchParams({ supportsAllDrives: 'true', ...params }).toString();
        return url;
    }

    private async request(url: URL, init: RequestInit): Promise<Response> {
        if (this.token == null) throw new Error('Google Drive needs a login');
        const response = await fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${this.token.value}` } });
        if (response.status === 401) {
            this.token = null;
            throw new Error('The login of Google Drive expired, try again');
        }
        return response;
    }

    private async readJson(response: Response): Promise<FileResource> {
        if (!response.ok) throw await this.errorOf(response);
        return await response.json() as FileResource;
    }

    private async errorOf(response: Response): Promise<Error> {
        const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
        return new Error(`Google Drive answered ${response.status}: ${body?.error?.message ?? response.statusText}`);
    }
}
