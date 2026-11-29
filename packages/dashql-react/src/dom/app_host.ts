/// Does the app run in a native host, the Electron app or the Tauri app on macOS or iOS? They install the bridge
/// `dashqlHost`.
export function isNativeHost(): boolean {
    return 'dashqlHost' in globalThis;
}

/// Does the app run in the desktop app on macOS? The window inlays the traffic lights into the app there. The bridge
/// names the platform of its host.
export function isMacDesktopHost(): boolean {
    return (globalThis as { dashqlHost?: { platform?: string } }).dashqlHost?.platform === 'macos';
}

/// Does the app run on a smartphone? Chromium tells it by `userAgentData.mobile`, the other browsers by the user agent:
/// an iPhone, or Android with `Mobile`, which the tablets leave out.
export function isPhone(): boolean {
    const nav = globalThis.navigator as (Navigator & { userAgentData?: { mobile?: boolean } }) | undefined;
    if (nav == null) return false;
    if (nav.userAgentData?.mobile !== undefined) return nav.userAgentData.mobile;
    return /iPhone|iPod|Android.+Mobile/.test(nav.userAgent);
}
