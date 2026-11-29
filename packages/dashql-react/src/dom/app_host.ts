/// Does the app run in a desktop host, the Electron app or the Tauri app? Both install the bridge `dashqlHost`.
export function isDesktopHost(): boolean {
    return 'dashqlHost' in globalThis;
}
