import { describe, expect, it, vi } from 'vitest';

import {
    ChannelReceiver,
    decodeFrame,
    encodeFrame,
    installDragRegions,
    installTauriBridge,
    isDragRegion,
    type TauriInternals,
} from './tauri_bridge.js';

/// The internals of Tauri with a host that answers from a table
function fakeTauri(answer: (op: string, args: unknown[]) => unknown) {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const callbacks = new Map<number, (data: unknown) => void>();
    const internals: TauriInternals = {
        invoke: async (command, args) => {
            calls.push({ command, args });
            return answer(args.op as string, args.args as unknown[]);
        },
        transformCallback: callback => {
            const id = callbacks.size + 7;
            callbacks.set(id, callback);
            return id;
        },
    };
    /// A message over the Channel of the last call of `op`
    const push = (op: string, data: unknown) => {
        const call = [...calls].reverse().find(call => call.args.op === op)!;
        callbacks.get(Number(String(call.args.onEvent).replace('__CHANNEL__:', '')))!(data);
    };
    return { internals, calls, push };
}

/// The members that the macOS host names, `BRIDGE_MEMBERS` of packages/dashql-tauri/src/lib.rs
const MACOS_HOST = { members: ['agent', 'dragRegions', 'oauthLoopback', 'openDirectory', 'updates'] };

/// The bridge that the Tauri internals install in a scope of the page of the macOS host
function createTauriBridge(internals: TauriInternals, fetchBytes: typeof fetch = (input, init) => fetch(input, init)): DashQLHostBridge {
    const scope = { __TAURI_INTERNALS__: internals, __DASHQL_TAURI_HOST__: MACOS_HOST, fetch: fetchBytes } as unknown as typeof globalThis;
    installTauriBridge(scope);
    return scope.dashqlHost!;
}

/// The promises that are due have run
async function settle(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 0));
}

describe('the bridge of the Tauri host', () => {
    it('calls the one command with the op, the arguments and the Channel', async () => {
        const tauri = fakeTauri(op => (op === 'fs.exists' ? true : null));
        const bridge = createTauriBridge(tauri.internals);
        expect(bridge.kind).toBe('tauri');
        expect(await bridge.fs.exists('/a/b')).toBe(true);
        await bridge.fs.mkdir('/a/c', { recursive: true });
        expect(tauri.calls).toEqual([
            { command: 'host', args: { op: 'fs.exists', args: ['/a/b'], onEvent: '__CHANNEL__:7' } },
            { command: 'host', args: { op: 'fs.mkdir', args: ['/a/c', { recursive: true }], onEvent: '__CHANNEL__:7' } },
        ]);
    });

    it('carries bytes over the loopback route of the host, with its token', async () => {
        const tauri = fakeTauri(op => (op === 'host.bytes' ? { url: 'https://127.0.0.1:47823/__dashql/host', token: 'the-token' } : null));
        const requests: Array<{ url: string; token: string | null; json: unknown; bytes: number[] }> = [];
        const fetchBytes = (async (url: string, init: RequestInit) => {
            const { json, bytes } = decodeFrame(init.body as Uint8Array);
            requests.push({ url, token: new Headers(init.headers).get('x-dashql-host-token'), json, bytes: [...bytes] });
            const op = (json as { op: string }).op;
            if (op === 'fs.readFile') return new Response(encodeFrame({ ok: null }, new Uint8Array([0, 1, 2, 255])));
            if (op === 'nativeProxyRequest') {
                return new Response(encodeFrame({ ok: { status: 200, statusText: 'OK', headers: [['a', 'b']] } }, new Uint8Array([7])));
            }
            if (op === 'fs.writeFile') return new Response(encodeFrame({ ok: null }));
            return new Response(encodeFrame({ error: 'Rejected filesystem path' }));
        }) as unknown as typeof fetch;
        const bridge = createTauriBridge(tauri.internals, fetchBytes);
        expect(await bridge.fs.readFile('/a')).toEqual(new Uint8Array([0, 1, 2, 255]));
        await bridge.fs.writeFile('/a', new Uint8Array([3, 4]));
        const response = await bridge.nativeProxyRequest({
            method: 'POST',
            url: 'dashql-native://localhost/http/streams',
            headers: [['dashql-endpoint', 'http://localhost:9']],
            body: new Uint8Array([1, 2, 3]),
        });
        expect(response).toEqual({ status: 200, statusText: 'OK', headers: [['a', 'b']], body: new Uint8Array([7]) });
        expect(requests).toEqual([
            { url: 'https://127.0.0.1:47823/__dashql/host', token: 'the-token', json: { op: 'fs.readFile', args: ['/a'] }, bytes: [] },
            { url: 'https://127.0.0.1:47823/__dashql/host', token: 'the-token', json: { op: 'fs.writeFile', args: ['/a'] }, bytes: [3, 4] },
            {
                url: 'https://127.0.0.1:47823/__dashql/host',
                token: 'the-token',
                json: {
                    op: 'nativeProxyRequest',
                    args: [{ headers: [['dashql-endpoint', 'http://localhost:9']], method: 'POST', url: 'dashql-native://localhost/http/streams' }],
                },
                bytes: [1, 2, 3],
            },
        ]);
        // The route comes from the host once
        expect(tauri.calls.map(call => call.args.op)).toEqual(['host.bytes']);
    });

    it('reads the handoff of the Electron app, its files over the bytes route', async () => {
        const tauri = fakeTauri(op => {
            if (op === 'host.bytes') return { url: '/__dashql/host', token: 't' };
            if (op === 'handoff.readMarker') return '{"format": 1}';
            return null;
        });
        const reads: unknown[] = [];
        const fetchBytes = (async (_url: string, init: RequestInit) => {
            reads.push(decodeFrame(init.body as Uint8Array).json);
            return new Response(encodeFrame({ ok: null }, new Uint8Array([5, 6])));
        }) as unknown as typeof fetch;
        const handoff = createTauriBridge(tauri.internals, fetchBytes).handoffImport!;
        expect(await handoff.readMarker()).toBe('{"format": 1}');
        expect(await handoff.readFile('workbooks/a/q.sql', 16, 2)).toEqual(new Uint8Array([5, 6]));
        await handoff.finish();
        expect(reads).toEqual([{ op: 'handoff.readFile', args: ['workbooks/a/q.sql', 16, 2] }]);
        expect(tauri.calls.map(call => call.args.op)).toEqual(['handoff.readMarker', 'host.bytes', 'handoff.finish']);
    });

    it('turns the errors of the bytes route into errors', async () => {
        const tauri = fakeTauri(() => ({ url: '/__dashql/host', token: 't' }));
        let status = 200;
        const fetchBytes = (async () =>
            status === 200 ? new Response(encodeFrame({ error: 'Rejected filesystem path' })) : new Response('Forbidden', { status })) as unknown as typeof fetch;
        const bridge = createTauriBridge(tauri.internals, fetchBytes);
        await expect(bridge.fs.readFile('/etc/passwd')).rejects.toThrow('fs.readFile: Rejected filesystem path');
        status = 403;
        await expect(bridge.fs.readFile('/a')).rejects.toThrow('fs.readFile: 403 Forbidden');
    });

    it('frames JSON and bytes', () => {
        const frame = encodeFrame({ op: 'x' }, new Uint8Array([9]));
        expect([...frame.subarray(0, 4)]).toEqual([10, 0, 0, 0]);
        expect(decodeFrame(frame)).toEqual({ json: { op: 'x' }, bytes: new Uint8Array([9]) });
        expect(() => decodeFrame(new Uint8Array([9, 0, 0, 0]))).toThrow('broken frame');
        expect(() => decodeFrame(new Uint8Array([1]))).toThrow('broken frame');
    });

    it('turns the refusals of the host into errors', async () => {
        const tauri = fakeTauri(() => {
            throw 'Rejected filesystem path';
        });
        const bridge = createTauriBridge(tauri.internals);
        await expect(bridge.fs.readTextFile('/etc/passwd')).rejects.toThrow('Rejected filesystem path');
    });

    it('delivers the deep links of the Channel to the listeners', async () => {
        const tauri = fakeTauri(op => (op === 'deepLinks.attach' ? [{ type: 'event', value: 'first' }] : null));
        const bridge = createTauriBridge(tauri.internals);
        const links: unknown[] = [];
        const stop = bridge.onDeepLink(link => links.push(link));
        expect(await bridge.getInitialDeepLinks()).toEqual([{ type: 'event', value: 'first' }]);
        tauri.push('deepLinks.attach', { index: 0, message: { type: 'deepLink', link: { type: 'zip', value: 'UEsDBA' } } });
        stop();
        tauri.push('deepLinks.attach', { index: 1, message: { type: 'deepLink', link: { type: 'zip', value: 'later' } } });
        expect(links).toEqual([{ type: 'zip', value: 'UEsDBA' }]);
    });

    it('answers a flush of the host once the handler wrote the changes', async () => {
        const tauri = fakeTauri(() => null);
        const bridge = createTauriBridge(tauri.internals);
        const ops = () => tauri.calls.map(call => [call.args.op, call.args.args]);
        let finish = () => {};
        const written = new Promise<void>(resolve => (finish = resolve));
        const events: string[] = [];
        const stop = bridge.onFlush(async () => {
            events.push('flush');
            await written;
            events.push('written');
        });
        expect(ops()).toEqual([['flush.attach', []]]);

        tauri.push('flush.attach', { index: 0, message: { type: 'flush', id: 3 } });
        await Promise.resolve();
        expect(events).toEqual(['flush']);
        expect(ops()).toEqual([['flush.attach', []]]);
        finish();
        await settle();
        expect(ops()).toEqual([['flush.attach', []], ['flush.done', [3]]]);
        expect(events).toEqual(['flush', 'written']);

        // Without a handler, and with one that fails, the host still gets its answer
        stop();
        tauri.push('flush.attach', { index: 1, message: { type: 'flush', id: 4 } });
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        bridge.onFlush(async () => {
            throw new Error('the disk is full');
        });
        tauri.push('flush.attach', { index: 2, message: { type: 'flush', id: 5 } });
        await settle();
        expect(error).toHaveBeenCalledWith('Failed to flush before closing', new Error('the disk is full'));
        error.mockRestore();
        expect(ops()).toEqual([['flush.attach', []], ['flush.done', [3]], ['flush.done', [4]], ['flush.done', [5]]]);
    });

    it('runs the OAuth loopback through the host', async () => {
        const tauri = fakeTauri((op, args) => {
            if (op === 'oauthLoopback.listen') return args[0] === 'http://localhost:8123/cb' ? 4 : null;
            if (op === 'oauthLoopback.wait') return { code: 'c', state: 's' };
            return null;
        });
        const bridge = createTauriBridge(tauri.internals);
        const loopback = bridge.oauthLoopback!;
        const id = await loopback.listen('http://localhost:8123/cb');
        expect(id).toBe(4);
        expect(await loopback.wait(id)).toEqual({ code: 'c', state: 's' });
        await loopback.close(id);
        expect(tauri.calls.map(call => [call.args.op, call.args.args])).toEqual([
            ['oauthLoopback.listen', ['http://localhost:8123/cb']],
            ['oauthLoopback.wait', [4]],
            ['oauthLoopback.close', [4]],
        ]);
    });

    it('runs the updates through the host and reports their status', async () => {
        const tauri = fakeTauri(op => {
            if (op === 'updates.check') return { status: 'available', channel: 'latest', version: '2.0.0-dev.1' };
            if (op === 'updates.attach') return { status: 'disabled' };
            return null;
        });
        const bridge = createTauriBridge(tauri.internals);
        const updates = bridge.updates!;
        const seen: unknown[] = [];
        const stop = updates.onStatus(status => seen.push(status));
        updates.onStatus(() => {});
        expect(await updates.check()).toEqual({ status: 'available', channel: 'latest', version: '2.0.0-dev.1' });
        await updates.download('latest');
        await updates.install();
        tauri.push('updates.attach', { index: 0, message: { type: 'updateStatus', status: { status: 'checking', channel: 'stable' } } });
        tauri.push('updates.attach', { index: 1, message: { type: 'deepLink', link: { type: 'event', value: 'x' } } });
        stop();
        tauri.push('updates.attach', { index: 2, message: { type: 'updateStatus', status: { status: 'checking', channel: 'latest' } } });
        expect(seen).toEqual([{ status: 'checking', channel: 'stable' }]);
        // The host hears once that the page listens
        expect(tauri.calls.map(call => [call.args.op, call.args.args])).toEqual([
            ['updates.attach', []],
            ['updates.check', []],
            ['updates.download', ['latest']],
            ['updates.install', []],
        ]);
    });

    it('attaches to the agents once before it asks or listens, and delivers their events and calls', async () => {
        const tauri = fakeTauri(op => (op === 'agent.info' ? { harnesses: [{ id: 'claude', available: true }] } : op === 'host.bytes' ? { url: '/r', token: 't' } : null));
        const files: unknown[] = [];
        const fetchBytes = (async (_url: string, init: RequestInit) => {
            const { json, bytes } = decodeFrame(init.body as Uint8Array);
            files.push({ json, bytes: [...bytes] });
            return new Response(encodeFrame({ ok: 'charts/a.svg' }));
        }) as unknown as typeof fetch;
        const agent = createTauriBridge(tauri.internals, fetchBytes).agent!;
        const ops = () => tauri.calls.map(call => [call.args.op, call.args.args]);
        expect(await agent.info()).toEqual({ harnesses: [{ id: 'claude', available: true }] });
        const seen: unknown[] = [];
        const stopEvents = agent.onEvent(event => seen.push(['event', event]));
        agent.onCall(call => seen.push(['call', call.callId]));
        agent.onCallCancel(callId => seen.push(['cancel', callId]));
        await agent.ask({ workbookId: 'w1', harness: 'claude', prompt: 'hi' });
        await agent.stop('w1');
        await settle();
        expect(ops()).toEqual([
            ['agent.info', []],
            ['agent.attach', []],
            ['agent.ask', [{ workbookId: 'w1', harness: 'claude', prompt: 'hi' }]],
            ['agent.stop', ['w1']],
        ]);
        tauri.push('agent.attach', { index: 0, message: { type: 'agentEvent', workbookId: 'w1', event: { event: 'Say', text: 'x' } } });
        tauri.push('agent.attach', { index: 1, message: { type: 'agentCall', call: { callId: 3, workbookId: 'w1', command: 'scripts', args: {}, input: null } } });
        tauri.push('agent.attach', { index: 2, message: { type: 'agentCallCancel', callId: 3 } });
        stopEvents();
        tauri.push('agent.attach', { index: 3, message: { type: 'agentEvent', workbookId: 'w1', event: { event: 'Say', text: 'later' } } });
        expect(seen).toEqual([
            ['event', { workbookId: 'w1', event: { event: 'Say', text: 'x' } }],
            ['call', 3],
            ['cancel', 3],
        ]);
        agent.reply({ callId: 3, out: 'o', exit: 0 });
        expect(await agent.writeFile({ workbookId: 'w1', kind: 'chart', name: 'a.svg', data: new Uint8Array([1, 2]) })).toBe('charts/a.svg');
        expect(files).toEqual([{ json: { op: 'agent.writeFile', args: [{ workbookId: 'w1', kind: 'chart', name: 'a.svg' }] }, bytes: [1, 2] }]);
        expect(ops().slice(4)).toEqual([
            ['agent.reply', [{ callId: 3, out: 'o', exit: 0 }]],
            ['host.bytes', []],
        ]);
    });

    it('sends a reply to a call only once the host took the one before', async () => {
        const tauri = fakeTauri(() => null);
        const pending: Array<() => void> = [];
        const invoke = tauri.internals.invoke;
        tauri.internals.invoke = async (command, args) => {
            const value = await invoke(command, args);
            if (args.op === 'agent.reply') await new Promise<void>(resolve => pending.push(resolve));
            return value;
        };
        const agent = createTauriBridge(tauri.internals).agent!;
        const replies = () => tauri.calls.filter(call => call.args.op === 'agent.reply').map(call => call.args.args);
        agent.reply({ callId: 3, out: 'o' });
        agent.reply({ callId: 3, exit: 0 });
        await settle();
        expect(replies()).toEqual([[{ callId: 3, out: 'o' }]]);
        pending.shift()!();
        await settle();
        expect(replies()).toEqual([[{ callId: 3, out: 'o' }], [{ callId: 3, exit: 0 }]]);
        pending.shift()!();
    });

    it('gives each op that attaches events a Channel of its own', async () => {
        const tauri = fakeTauri(op => (op === 'deepLinks.attach' ? [] : null));
        const bridge = createTauriBridge(tauri.internals);
        const seen: string[] = [];
        bridge.updates!.onStatus(status => seen.push(status.status));
        bridge.onFlush(async () => {
            seen.push('flush');
        });
        await bridge.getInitialDeepLinks();
        await bridge.fs.exists('/a');
        const channels = tauri.calls.map(call => call.args.onEvent);
        expect(new Set(channels).size).toBe(4);
        // Rust numbers the messages of each Channel from 0
        tauri.push('updates.attach', { index: 0, message: { type: 'updateStatus', status: { status: 'disabled' } } });
        tauri.push('flush.attach', { index: 0, message: { type: 'flush', id: 1 } });
        await settle();
        expect(seen).toEqual(['disabled', 'flush']);
    });

    it('installs itself only in the web view of Tauri and only once', () => {
        const tauri = fakeTauri(() => null);
        const scope = { __TAURI_INTERNALS__: tauri.internals, __DASHQL_TAURI_HOST__: MACOS_HOST } as unknown as typeof globalThis;
        installTauriBridge(scope);
        const installed = scope.dashqlHost;
        expect(installed?.kind).toBe('tauri');
        installTauriBridge(scope);
        expect(scope.dashqlHost).toBe(installed);
        const web = {} as typeof globalThis;
        installTauriBridge(web);
        expect(web.dashqlHost).toBeUndefined();
    });

    it('leaves out what the host lacks, the iOS host has only reload', async () => {
        const tauri = fakeTauri(() => null);
        const scope = {
            __TAURI_INTERNALS__: tauri.internals,
            __DASHQL_TAURI_HOST__: { members: ['reload'] },
        } as unknown as typeof globalThis;
        installTauriBridge(scope);
        const bridge = scope.dashqlHost!;
        for (const member of ['agent', 'oauthLoopback', 'openDirectory', 'updates'] as const) {
            expect(bridge[member], member).toBeUndefined();
        }
        expect(bridge.platform).toBe('ios');
        expect(bridge.fs).toBeDefined();
        expect(bridge.onFlush).toBeDefined();
        await bridge.reload!();
        expect(tauri.calls.map(call => call.args.op)).toEqual(['window.reload']);
    });

    it('has the members that the macOS host names', () => {
        const desktop = createTauriBridge(fakeTauri(() => null).internals);
        expect(desktop.platform).toBe('macos');
        expect(desktop.reload).toBeUndefined();
        expect(desktop.agent).toBeDefined();
        expect(desktop.openDirectory).toBeDefined();
    });

    it('fails when the host names no members', () => {
        const scope = { __TAURI_INTERNALS__: fakeTauri(() => null).internals } as unknown as typeof globalThis;
        expect(() => installTauriBridge(scope)).toThrow('The Tauri host names no members of the bridge');
        expect(scope.dashqlHost).toBeUndefined();
    });
});

describe('the drag regions of the Tauri host', () => {
    function page(html: string): HTMLElement {
        const root = document.createElement('div');
        root.innerHTML = html;
        return root;
    }

    it('follow the rules of -webkit-app-region in globals.css', () => {
        const root = page(`
            <header data-electron-drag-region>
                <span id="text">DashQL</span>
                <button id="button"><svg id="icon"></svg></button>
                <div data-electron-drag-region="false"><span id="off"></span></div>
                <button id="draggable-button" data-electron-drag-region></button>
                <div role="button"><span id="role"></span></div>
                <input id="input">
            </header>
            <main><span id="outside"></span></main>`);
        const at = (id: string) => root.querySelector(`#${id}`);
        expect(isDragRegion(root.querySelector('header'))).toBe(true);
        expect(isDragRegion(at('text'))).toBe(true);
        expect(isDragRegion(at('button'))).toBe(false);
        expect(isDragRegion(at('icon'))).toBe(false);
        expect(isDragRegion(at('off'))).toBe(false);
        expect(isDragRegion(at('draggable-button'))).toBe(true);
        expect(isDragRegion(at('role'))).toBe(false);
        expect(isDragRegion(at('input'))).toBe(false);
        expect(isDragRegion(at('outside'))).toBe(false);
        expect(isDragRegion(null)).toBe(false);
    });

    it('drag on a press and zoom on a double click', () => {
        const root = page('<header data-electron-drag-region><span id="text"></span></header><button id="button"></button>');
        const target = document.implementation.createHTMLDocument('drag');
        target.body.append(root);
        const ops: string[] = [];
        installDragRegions(target, async op => ops.push(op));
        const press = (id: string, detail: number, button = 0) => {
            const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail, button });
            target.getElementById(id)!.dispatchEvent(event);
            return event.defaultPrevented;
        };
        expect(press('text', 1)).toBe(true);
        expect(press('text', 2)).toBe(true);
        expect(press('text', 1, 2)).toBe(false);
        expect(press('text', 3)).toBe(false);
        expect(press('button', 1)).toBe(false);
        expect(ops).toEqual(['window.startDragging', 'window.toggleMaximize']);
    });
});

describe('ChannelReceiver', () => {
    it('delivers the messages in the order Rust sent them', () => {
        const delivered: unknown[] = [];
        const receiver = new ChannelReceiver(message => delivered.push(message));
        receiver.receive({ index: 1, message: 'b' });
        expect(delivered).toEqual([]);
        receiver.receive({ index: 0, message: 'a' });
        receiver.receive({ index: 2, message: 'c' });
        receiver.receive({ end: true, index: 3 });
        receiver.receive('garbage');
        expect(delivered).toEqual(['a', 'b', 'c']);
    });
});
