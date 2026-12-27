import type { WorkbookDriveLink } from '@akohn/dashql';

// A drive holds `.dashql` files of the user, e.g. Google Drive. The app opens and saves workbooks through this interface
// (drive_provider.tsx), an implementation knows the login, the picker and the web API of one drive. See
// docs/wip/google_drive.md.

/// A file in a drive
export interface DriveFile {
    /// The id in the drive
    id: string;
    /// The file name
    name: string;
    /// Names the content of the file, another content has another revision
    revision: string;
    /// May the user save to the file?
    writable: boolean;
    /// The page of the file in the drive, where the user shares it. Null if the drive has none.
    webUrl: string | null;
}

/// A drive
export interface DriveBackend {
    /// The name in links and in the workbook files, it never changes
    readonly id: string;
    /// The name that the user reads
    readonly displayName: string;
    /// Can the drive be used without a login that the user sees?
    readonly signedIn: boolean;

    // The browser opens a popup only during a click: a call of the two below opens it before it awaits anything

    /// Log in, with another account if asked for. Does nothing while signed in unless the account changes.
    signIn(signal: AbortSignal, options?: { chooseAccount?: boolean }): Promise<void>;
    /// Let the user pick a file, which the app may use from then on, and log in if needed. A file id opens the picker at
    /// the file. Resolves with the id of the file, null if the user picked none.
    pickFile(signal: AbortSignal, fileId?: string): Promise<string | null>;

    // The calls below need a login

    /// Look up a file, null if it is gone or if the app may not see it
    getFile(fileId: string, signal: AbortSignal): Promise<DriveFile | null>;
    /// Read the content of a file
    readFile(fileId: string, signal: AbortSignal): Promise<Blob>;
    /// Create a file, in the default folder of the drive
    createFile(name: string, content: Blob, signal: AbortSignal): Promise<DriveFile>;
    /// Replace the content of a file
    updateFile(fileId: string, content: Blob, signal: AbortSignal): Promise<DriveFile>;
}

/// The link of a workbook to a file in a drive
export function driveLinkOf(backend: DriveBackend, file: DriveFile): WorkbookDriveLink {
    return { provider: backend.id, fileId: file.id, revision: file.revision };
}

/// The parameter of a link of the app that opens a file in a drive, `?drive=<drive>:<file id>`
export const DRIVE_QUERY_PARAMETER = 'drive';

/// A file in a drive that a link names
export interface DriveFileRef {
    provider: string;
    fileId: string;
}

/// Read the parameter of a link, null if it names no file
export function parseDriveParameter(value: string): DriveFileRef | null {
    const separator = value.indexOf(':');
    if (separator <= 0 || separator === value.length - 1) return null;
    return { provider: value.slice(0, separator), fileId: value.slice(separator + 1) };
}

/// The link of the app that opens a file in a drive
export function driveFileLink(base: string, file: DriveFileRef): string {
    const url = new URL('/', base);
    url.searchParams.set(DRIVE_QUERY_PARAMETER, `${file.provider}:${file.fileId}`);
    return url.toString();
}
