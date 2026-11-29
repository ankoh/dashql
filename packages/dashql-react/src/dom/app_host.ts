/// Does the app run in a desktop host, the Electron app or the Tauri app? Both install the bridge `dashqlHost`.
export function isDesktopHost(): boolean {
    return 'dashqlHost' in globalThis;
}

/// Does the app run in the desktop app on macOS? The window inlays the traffic lights into the app there. The desktop
/// app is packaged for macOS only, and the one other host, the Tauri app on iOS, doesn't update itself.
export function isMacDesktopHost(): boolean {
    return (globalThis as { dashqlHost?: { updates?: unknown } }).dashqlHost?.updates !== undefined;
}
