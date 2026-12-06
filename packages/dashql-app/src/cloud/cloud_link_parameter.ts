// The parameter of a cloud link in the query string. A module without imports of the app, so the preview route and the
// cloud setup gate share it without importing each other (the gate imports the setup page, which imports the navbar).

/// The parameter of a link that points to the cloud: `https://dashql.app/?cloud` asks to set up a cloud, a value names
/// the cloud connection of the published workbook of the path (docs/design/cloud.md, Cloud Links)
export const CLOUD_QUERY_PARAMETER = 'cloud';

/// The value of the parameter `cloud` of a query string: null without it, empty for a link that asks to set up a cloud
export function cloudLinkParameter(search: string): string | null {
    return new URLSearchParams(search).get(CLOUD_QUERY_PARAMETER);
}
