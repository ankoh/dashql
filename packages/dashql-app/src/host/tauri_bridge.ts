// The bridge of the Tauri host (docs/wip/tauri_migration.md). The page reaches one Tauri command, `host(op, args,
// onEvent)`: every member of `dashqlHost` is an op of it, and the host pushes its events (deep links, ...) over one
// Channel that every call passes. The page uses no plugin and no other command, `withGlobalTauri` is false: the bridge
// talks to `__TAURI_INTERNALS__` directly, as `@tauri-apps/api` would.

/// What the bridge needs of `window.__TAURI_INTERNALS__`
export interface TauriInternals {
    invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
    transformCallback(callback: (data: unknown) => void, once?: boolean): number;
}

/// An event that the host pushes over the Channel
export type TauriHostEvent =
    | { type: 'deepLink'; link: { type: 'event' | 'workbook' | 'zip'; value: string } }
    /// Write the pending changes, the window closes or the app quits, then answer with `flush.done`
    | { type: 'flush'; id: number };

/// A message of a Tauri Channel: Rust numbers its messages, a large one is fetched and may overtake a smaller one
type ChannelMessage = { message: unknown; index: number } | { end: true; index: number };

/// Bytes as base64, the JSON of the IPC has no bytes
interface Base64 {
    base64: string;
}

function toBase64(bytes: Uint8Array): Base64 {
    const native = (bytes as Uint8Array & { toBase64?(): string }).toBase64;
    if (native !== undefined) return { base64: native.call(bytes) };
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return { base64: btoa(binary) };
}

function fromBase64(value: unknown): Uint8Array {
    const encoded = (value as Base64 | null)?.base64;
    if (typeof encoded !== 'string') throw new Error('The host sent no bytes');
    const native = (Uint8Array as unknown as { fromBase64?(text: string): Uint8Array }).fromBase64;
    if (native !== undefined) return native(encoded);
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; ++i) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

/// The messages of a Channel in the order Rust sent them
export class ChannelReceiver {
    private next = 0;
    private readonly pending = new Map<number, unknown>();

    constructor(private readonly deliver: (message: unknown) => void) {}

    receive(data: unknown): void {
        const message = data as ChannelMessage;
        if (typeof message?.index !== 'number') return;
        if ('end' in message) return;
        this.pending.set(message.index, message.message);
        while (this.pending.has(this.next)) {
            const value = this.pending.get(this.next);
            this.pending.delete(this.next);
            ++this.next;
            this.deliver(value);
        }
    }
}

/// The drag regions of globals.css: `-webkit-app-region` is a property of Chromium, WebKit has none. The elements that
/// the rules make no-drag, an element with `data-electron-drag-region` other than "false" is a drag region even then
const NO_DRAG = 'a, button, input, select, textarea, [contenteditable="true"], [role="button"], [data-electron-drag-region="false"], [data-electron-drag-region="false"] *';

/// Does a press on `target` drag the window? The closest element with a region decides, like the regions of Chromium
export function isDragRegion(target: EventTarget | null): boolean {
    for (let element = target instanceof Element ? target : null; element !== null; element = element.parentElement) {
        const region = element.getAttribute('data-electron-drag-region');
        if (region !== null && region !== 'false') return true;
        if (element.matches(NO_DRAG)) return false;
    }
    return false;
}

/// Drag the window from the drag regions, zoom it on a double click, as a title bar does
export function installDragRegions(document: Document, call: (op: string) => Promise<unknown>): void {
    document.addEventListener('mousedown', event => {
        if (event.button !== 0 || (event.detail !== 1 && event.detail !== 2) || !isDragRegion(event.target)) return;
        // No text selection and no focus change, the press belongs to the window
        event.preventDefault();
        call(event.detail === 2 ? 'window.toggleMaximize' : 'window.startDragging').catch((error: unknown) => {
            console.warn('The window did not move', error);
        });
    });
}

/// One op of the host
type HostCall = (op: string, args?: unknown[]) => Promise<unknown>;

/// The bridge over the internals of Tauri
export function createTauriBridge(internals: TauriInternals): DashQLHostBridge {
    return createTauriHost(internals).bridge;
}

function createTauriHost(internals: TauriInternals): { bridge: DashQLHostBridge; call: HostCall } {
    const listeners = new Set<(event: TauriHostEvent) => void>();
    const receiver = new ChannelReceiver(message => {
        for (const listener of listeners) {
            try {
                listener(message as TauriHostEvent);
            } catch (error) {
                console.error('A listener of the host failed', error);
            }
        }
    });
    const channel = `__CHANNEL__:${internals.transformCallback(data => receiver.receive(data))}`;
    const call: HostCall = async (op, args = []) => {
        try {
            return await internals.invoke('host', { op, args, onEvent: channel });
        } catch (error) {
            throw error instanceof Error ? error : new Error(`${op}: ${String(error)}`);
        }
    };
    const listen = (handler: (event: TauriHostEvent) => void) => {
        listeners.add(handler);
        return () => {
            listeners.delete(handler);
        };
    };
    const fs = (op: string) => async (...args: unknown[]) => await call(`fs.${op}`, args);
    // The host asks before the window closes and before the app quits, and waits for the answer at most 5 s
    let flushHandler: (() => Promise<void>) | null = null;
    let flushAttached = false;
    const onFlush = (handler: () => Promise<void>) => {
        flushHandler = handler;
        if (!flushAttached) {
            flushAttached = true;
            listen(event => {
                if (event.type !== 'flush') return;
                const handler = flushHandler;
                void (async () => {
                    try {
                        if (handler !== null) await handler();
                    } catch (error) {
                        console.error('Failed to flush before closing', error);
                    }
                    await call('flush.done', [event.id]);
                })().catch((error: unknown) => console.error('The host missed the flush', error));
            });
            call('flush.attach').catch((error: unknown) => console.error('The host will not wait for flushes', error));
        }
        return () => {
            if (flushHandler === handler) flushHandler = null;
        };
    };
    const bridge: DashQLHostBridge = {
        kind: 'tauri',
        claimWorkbookFolder: async path => (await call('claimWorkbookFolder', [path])) as boolean,
        confirm: async options => (await call('confirm', [options])) as boolean,
        fs: {
            exists: fs('exists') as DashQLHostBridge['fs']['exists'],
            fileStamp: fs('fileStamp') as DashQLHostBridge['fs']['fileStamp'],
            listFiles: fs('listFiles') as DashQLHostBridge['fs']['listFiles'],
            mkdir: fs('mkdir') as DashQLHostBridge['fs']['mkdir'],
            readDir: fs('readDir') as DashQLHostBridge['fs']['readDir'],
            readFile: async path => fromBase64(await call('fs.readFile', [path])),
            readTextFile: fs('readTextFile') as DashQLHostBridge['fs']['readTextFile'],
            remove: fs('remove') as DashQLHostBridge['fs']['remove'],
            rename: fs('rename') as DashQLHostBridge['fs']['rename'],
            stat: fs('stat') as DashQLHostBridge['fs']['stat'],
            writeFile: async (path, data) => {
                await call('fs.writeFile', [path, toBase64(data)]);
            },
            writeTextFile: fs('writeTextFile') as DashQLHostBridge['fs']['writeTextFile'],
        },
        getInitialDeepLinks: async () => (await call('deepLinks.attach')) as Awaited<ReturnType<DashQLHostBridge['getInitialDeepLinks']>>,
        onDeepLink: listener => listen(event => {
            if (event.type === 'deepLink') listener(event.link);
        }),
        onFlush,
        openDirectory: async title => (await call('openDirectory', [title])) as string | null,
        openExternal: async url => {
            await call('openExternal', [url]);
        },
        setColorScheme: async scheme => {
            await call('setColorScheme', [scheme]);
        },
    };
    return { bridge, call };
}

/// Install the bridge as `globalThis.dashqlHost` in the web view of the Tauri host, before the app reads it, and the
/// drag regions of the window
export function installTauriBridge(scope: typeof globalThis = globalThis): void {
    const internals = (scope as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
    if (internals === undefined || scope.dashqlHost !== undefined) return;
    const host = createTauriHost(internals);
    scope.dashqlHost = host.bridge;
    if (scope.document !== undefined) installDragRegions(scope.document, op => host.call(op));
}

installTauriBridge();
