/// The endpoint of the native proxy of the desktop app
export const NATIVE_PROXY_ENDPOINT = 'dashql-native://localhost';

/// Does the host offer the native proxy? Without it the page has no gRPC and sends its requests itself.
export function hasNativeProxy(): boolean {
    return globalThis.dashqlHost?.nativeProxyRequest !== undefined;
}

export async function nativeProxyFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const bridge = globalThis.dashqlHost;
    if (bridge?.nativeProxyRequest === undefined) return await fetch(request);

    const headers: Array<[string, string]> = [];
    request.headers.forEach((value, name) => headers.push([name, value]));
    const response = await bridge.nativeProxyRequest({
        body: new Uint8Array(await request.arrayBuffer()),
        headers,
        method: request.method,
        url: request.url,
    }) as {body: Uint8Array; headers: Array<[string, string]>; status: number; statusText: string};
    return new Response(new Uint8Array(response.body), {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText,
    });
}
