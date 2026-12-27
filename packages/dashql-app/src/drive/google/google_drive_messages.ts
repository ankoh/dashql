// The messages between the app and gdrive.html, the popup with the login and the picker of Google. The app is
// isolated and has no reference to its popups, so both talk over a BroadcastChannel of the origin. Every message names
// the flow that the app started, other tabs ignore it.

export const GOOGLE_DRIVE_CHANNEL = 'dashql_google_drive';
export const GOOGLE_DRIVE_PAGE = '/gdrive.html';

/// The popup tells the app
export type GoogleDrivePageMessage =
    /// The page is open. After a login it has the access token, or the error of the login.
    | { kind: 'opened'; flow: string; accessToken: string | null; expiresInSeconds: number; error: string | null }
    /// The picker closed, with the picked file or without one
    | { kind: 'picked'; flow: string; fileId: string | null; error: string | null };

/// The app tells the popup
export type GoogleDriveAppMessage =
    | { kind: 'close'; flow: string }
    | { kind: 'pick'; flow: string; accessToken: string; appId: string; apiKey: string | null; fileId: string | null };
