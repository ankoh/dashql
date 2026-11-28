export enum AppHost {
    WEB = 'web',
    /// A native host: the Electron app or the Tauri app
    NATIVE = 'native',
}

export function getAppHost(): AppHost {
    if ('dashqlHost' in globalThis) return AppHost.NATIVE;
    return AppHost.WEB;
}

/// The host that the startup result reports, the kind of the bridge of the native host
export function getStartupHost(): 'electron' | 'tauri' | 'web' {
    return (globalThis as { dashqlHost?: { kind?: 'electron' | 'tauri' } }).dashqlHost?.kind ?? 'web';
}

export function isDesktopHost(): boolean {
    return getAppHost() !== AppHost.WEB;
}
