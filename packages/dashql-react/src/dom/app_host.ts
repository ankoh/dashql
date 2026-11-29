/// Does the app run in a desktop host, the Electron app or the Tauri app? Both install the bridge `dashqlHost`.
export function isDesktopHost(): boolean {
    return 'dashqlHost' in globalThis;
}

/// Does the app run in the desktop app on macOS? The window inlays the traffic lights into the app there. The desktop
/// app is packaged for macOS only, and the one other host, the Tauri app on iOS, doesn't update itself.
export function isMacDesktopHost(): boolean {
    return (globalThis as { dashqlHost?: { updates?: unknown } }).dashqlHost?.updates !== undefined;
}

/// Does the app run on a smartphone? Chromium tells it by `userAgentData.mobile`, the other browsers by the user agent:
/// an iPhone, or Android with `Mobile`, which the tablets leave out.
export function isPhone(): boolean {
    const nav = globalThis.navigator as (Navigator & { userAgentData?: { mobile?: boolean } }) | undefined;
    if (nav == null) return false;
    if (nav.userAgentData?.mobile !== undefined) return nav.userAgentData.mobile;
    return /iPhone|iPod|Android.+Mobile/.test(nav.userAgent);
}
