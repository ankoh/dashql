// The URL of the app that a shared link opens

/// The URL of the app that a shared link opens: in a browser the origin of the page, e.g. the dev server on localhost or
/// dev.dashql.app, so the link opens the app it was shared from. The desktop apps serve the page on a loopback origin
/// that no other device reaches, their links open the web app (`DASHQL_APP_URL`).
export function shareLinkBase(): string {
    const origin = globalThis.location?.origin ?? '';
    return globalThis.dashqlHost == null && /^https?:\/\//.test(origin) ? origin : process.env.DASHQL_APP_URL!;
}
