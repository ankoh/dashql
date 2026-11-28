// The bridge of the Tauri host (docs/wip/tauri_migration.md). The page reaches one Tauri command, `host(op, args,
// onEvent)`: every member of `dashqlHost` is an op of it, and the host pushes its events (deep links, ...) over the
// Channel of the op that attached them. Each attach has a Channel of its own: Rust numbers the messages per Channel,
// two on one callback would mix their numbers. The page uses no plugin and no other command, `withGlobalTauri` is false: the bridge
// talks to `__TAURI_INTERNALS__` directly, as `@tauri-apps/api` would.

/// What the bridge needs of `window.__TAURI_INTERNALS__`
export interface TauriInternals {
    invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
    transformCallback(callback: (data: unknown) => void, once?: boolean): number;
}

/// An event that the host pushes over the Channel
export type TauriHostEvent =
    | { type: 'deepLink'; link: { type: 'event' | 'workbook' | 'zip'; value: string } }
    | { type: 'updateStatus'; status: DashQLHostUpdateStatus }
    /// Write the pending changes, the window closes or the app quits, then answer with `flush.done`
    | { type: 'flush'; id: number }
    /// The agents, after `agent.attach` (packages/dashql-tauri/src/agent.rs)
    | { type: 'agentEvent'; workbookId: string; event: DashQLAgentEvent }
    | { type: 'agentCall'; call: DashQLAgentCall }
    | { type: 'agentCallCancel'; callId: number };

/// A message of a Tauri Channel: Rust numbers its messages, a large one is fetched and may overtake a smaller one
type ChannelMessage = { message: unknown; index: number } | { end: true; index: number };

/// A body of the bytes route of the host (packages/dashql-tauri/src/host_bytes.rs): the length of the JSON as a
/// little-endian u32, the JSON, the bytes
export function encodeFrame(json: unknown, bytes: Uint8Array = new Uint8Array()): Uint8Array<ArrayBuffer> {
    const text = new TextEncoder().encode(JSON.stringify(json));
    const frame = new Uint8Array(4 + text.byteLength + bytes.byteLength);
    new DataView(frame.buffer).setUint32(0, text.byteLength, true);
    frame.set(text, 4);
    frame.set(bytes, 4 + text.byteLength);
    return frame;
}

export function decodeFrame(frame: Uint8Array): { json: unknown; bytes: Uint8Array } {
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const length = frame.byteLength >= 4 ? view.getUint32(0, true) : -1;
    if (length < 0 || 4 + length > frame.byteLength) throw new Error('The host sent a broken frame');
    const json: unknown = JSON.parse(new TextDecoder().decode(frame.subarray(4, 4 + length)));
    return { json, bytes: frame.subarray(4 + length) };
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

/// The optional members of the bridge that a host may lack. The host names the ones it has in
/// `__DASHQL_TAURI_HOST__`, an initialization script of packages/dashql-tauri/src/lib.rs: iOS has only `reload`
export type TauriHostMember = 'agent' | 'confirm' | 'dragRegions' | 'oauthLoopback' | 'openDirectory' | 'reload' | 'updates';

/// The members of the macOS host
export const DESKTOP_MEMBERS: readonly TauriHostMember[] = ['agent', 'confirm', 'dragRegions', 'oauthLoopback', 'openDirectory', 'updates'];

/// The members that the host of the scope names, those of the desktop if it names none
export function hostMembers(scope: typeof globalThis = globalThis): ReadonlySet<TauriHostMember> {
    const members = (scope as { __DASHQL_TAURI_HOST__?: { members?: unknown } }).__DASHQL_TAURI_HOST__?.members;
    return new Set(Array.isArray(members) ? (members as TauriHostMember[]) : DESKTOP_MEMBERS);
}

/// The bridge over the internals of Tauri
export function createTauriBridge(
    internals: TauriInternals,
    fetchBytes: typeof fetch = (input, init) => fetch(input, init),
    members: ReadonlySet<TauriHostMember> = new Set(DESKTOP_MEMBERS),
): DashQLHostBridge {
    return createTauriHost(internals, fetchBytes, members).bridge;
}

function createTauriHost(internals: TauriInternals, fetchBytes: typeof fetch, members: ReadonlySet<TauriHostMember>): { bridge: DashQLHostBridge; call: HostCall } {
    const listeners = new Set<(event: TauriHostEvent) => void>();
    const deliver = (message: unknown) => {
        for (const listener of listeners) {
            try {
                listener(message as TauriHostEvent);
            } catch (error) {
                console.error('A listener of the host failed', error);
            }
        }
    };
    // A Channel of its own for each op that attaches events, one for all other ops, over which the host sends nothing
    const openChannel = () => {
        const receiver = new ChannelReceiver(deliver);
        return `__CHANNEL__:${internals.transformCallback(data => receiver.receive(data))}`;
    };
    const quiet = openChannel();
    const call: HostCall = async (op, args = []) => {
        try {
            return await internals.invoke('host', { op, args, onEvent: op.endsWith('.attach') ? openChannel() : quiet });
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
    // The ops with bytes go over the loopback server: on macOS and iOS Tauri returns the result of an invoke as a
    // script that WebKit evaluates, 32 MiB took 8 s (docs/reports/tauri_results.md)
    let bytesRoute: Promise<{ url: string; token: string }> | null = null;
    const callBytes = async (op: string, args: unknown[], bytes?: Uint8Array): Promise<{ value: unknown; bytes: Uint8Array }> => {
        bytesRoute ??= call('host.bytes') as Promise<{ url: string; token: string }>;
        let route: { url: string; token: string };
        try {
            route = await bytesRoute;
        } catch (error) {
            bytesRoute = null;
            throw error;
        }
        const response = await fetchBytes(route.url, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream', 'x-dashql-host-token': route.token },
            body: encodeFrame({ op, args }, bytes),
        });
        if (!response.ok) throw new Error(`${op}: ${response.status} ${await response.text()}`);
        const answer = decodeFrame(new Uint8Array(await response.arrayBuffer()));
        const json = answer.json as { ok?: unknown; error?: string };
        if (json.error !== undefined) throw new Error(`${op}: ${json.error}`);
        return { value: json.ok, bytes: answer.bytes };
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
    // The status of the updates comes over the Channel once the page listens
    let updatesAttached = false;
    const onUpdateStatus = (listener: (status: DashQLHostUpdateStatus) => void) => {
        const stop = listen(event => {
            if (event.type === 'updateStatus') listener(event.status);
        });
        if (!updatesAttached) {
            updatesAttached = true;
            call('updates.attach').catch((error: unknown) => console.error('The host will not report updates', error));
        }
        return stop;
    };
    // The page attaches to the agents once, before it asks or listens: the host sends the events of the turns and the
    // calls of their agents over the Channel of the attach, and stops the turns of a page that loads again
    let agentAttached: Promise<unknown> | null = null;
    const attachAgent = async () => {
        agentAttached ??= call('agent.attach').catch((error: unknown) => {
            agentAttached = null;
            throw error;
        });
        await agentAttached;
    };
    const listenAgent = (handler: (event: TauriHostEvent) => void) => {
        const stop = listen(handler);
        attachAgent().catch((error: unknown) => console.error('The host will not report the agents', error));
        return stop;
    };
    const agent: DashQLAgentBridge = {
        info: async () => (await call('agent.info')) as Awaited<ReturnType<DashQLAgentBridge['info']>>,
        ask: async request => {
            await attachAgent();
            await call('agent.ask', [{ workbookId: request.workbookId, harness: request.harness, prompt: request.prompt }]);
        },
        stop: async workbookId => {
            await call('agent.stop', [workbookId]);
        },
        forget: async workbookId => {
            await call('agent.forget', [workbookId]);
        },
        readConversation: async workbookId => await call('agent.readConversation', [workbookId]),
        writeConversation: async (workbookId, conversation) => {
            await call('agent.writeConversation', [workbookId, conversation]);
        },
        onEvent: listener => listenAgent(event => {
            if (event.type === 'agentEvent') listener({ workbookId: event.workbookId, event: event.event });
        }),
        onCall: listener => listenAgent(event => {
            if (event.type === 'agentCall') listener(event.call);
        }),
        onCallCancel: listener => listenAgent(event => {
            if (event.type === 'agentCallCancel') listener(event.callId);
        }),
        reply: reply => {
            call('agent.reply', [{ callId: reply.callId, out: reply.out, err: reply.err, exit: reply.exit }]).catch((error: unknown) => {
                console.error('The host missed the answer of a call', error);
            });
        },
        writeFile: async file => {
            await attachAgent();
            const answer = await callBytes('agent.writeFile', [{ workbookId: file.workbookId, kind: file.kind, name: file.name }], file.data);
            return answer.value as string;
        },
    };
    const bridge: DashQLHostBridge = {
        kind: 'tauri',
        agent,
        claimWorkbookFolder: async path => (await call('claimWorkbookFolder', [path])) as boolean,
        confirm: async options => (await call('confirm', [options])) as boolean,
        reload: async () => {
            await call('window.reload');
        },
        fs: {
            exists: fs('exists') as DashQLHostBridge['fs']['exists'],
            fileStamp: fs('fileStamp') as DashQLHostBridge['fs']['fileStamp'],
            listFiles: fs('listFiles') as DashQLHostBridge['fs']['listFiles'],
            mkdir: fs('mkdir') as DashQLHostBridge['fs']['mkdir'],
            readDir: fs('readDir') as DashQLHostBridge['fs']['readDir'],
            readFile: async path => (await callBytes('fs.readFile', [path])).bytes,
            readTextFile: fs('readTextFile') as DashQLHostBridge['fs']['readTextFile'],
            remove: fs('remove') as DashQLHostBridge['fs']['remove'],
            rename: fs('rename') as DashQLHostBridge['fs']['rename'],
            stat: fs('stat') as DashQLHostBridge['fs']['stat'],
            writeFile: async (path, data) => {
                await callBytes('fs.writeFile', [path], data);
            },
            writeTextFile: fs('writeTextFile') as DashQLHostBridge['fs']['writeTextFile'],
        },
        // The storage that the Electron app handed off, src/handoff.rs of the host
        handoffImport: {
            readMarker: async () => (await call('handoff.readMarker')) as string | null,
            readFile: async (path, offset, length) => (await callBytes('handoff.readFile', [path, offset, length])).bytes,
            finish: async () => {
                await call('handoff.finish');
            },
        },
        getInitialDeepLinks: async () => (await call('deepLinks.attach')) as Awaited<ReturnType<DashQLHostBridge['getInitialDeepLinks']>>,
        onDeepLink: listener => listen(event => {
            if (event.type === 'deepLink') listener(event.link);
        }),
        onFlush,
        nativeProxyRequest: async request => {
            const { body, headers, method, url } = request as { body: Uint8Array; headers: string[][]; method: string; url: string };
            const answer = await callBytes('nativeProxyRequest', [{ headers, method, url }], body);
            return { ...(answer.value as { headers: string[][]; status: number; statusText: string }), body: answer.bytes };
        },
        oauthLoopback: {
            listen: async callbackUrl => (await call('oauthLoopback.listen', [callbackUrl])) as number,
            wait: async loopbackId => (await call('oauthLoopback.wait', [loopbackId])) as DashQLOAuthLoopbackResult,
            close: async loopbackId => {
                await call('oauthLoopback.close', [loopbackId]);
            },
        },
        openDirectory: async title => (await call('openDirectory', [title])) as string | null,
        openExternal: async url => {
            await call('openExternal', [url]);
        },
        setColorScheme: async scheme => {
            await call('setColorScheme', [scheme]);
        },
        updates: {
            check: async channel => (await call('updates.check', channel === undefined ? [] : [channel])) as DashQLHostUpdateStatus,
            download: async channel => {
                await call('updates.download', [channel]);
            },
            getStatus: async () => (await call('updates.getStatus')) as DashQLHostUpdateStatus,
            install: async () => {
                await call('updates.install');
            },
            onStatus: onUpdateStatus,
        },
    };
    // The host leaves out what it lacks, the page takes the path of the web app
    for (const member of ['agent', 'confirm', 'oauthLoopback', 'openDirectory', 'reload', 'updates'] as const) {
        if (!members.has(member)) delete bridge[member];
    }
    return { bridge, call };
}

/// Install the bridge as `globalThis.dashqlHost` in the web view of the Tauri host, before the app reads it, and the
/// drag regions of the window
export function installTauriBridge(scope: typeof globalThis = globalThis): void {
    const internals = (scope as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
    if (internals === undefined || scope.dashqlHost !== undefined) return;
    const members = hostMembers(scope);
    const host = createTauriHost(internals, (input, init) => scope.fetch(input, init), members);
    scope.dashqlHost = host.bridge;
    if (scope.document !== undefined && members.has('dragRegions')) installDragRegions(scope.document, op => host.call(op));
}

installTauriBridge();
