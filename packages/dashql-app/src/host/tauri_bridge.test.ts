import { describe, expect, it, vi } from 'vitest';

import { ChannelReceiver, createTauriBridge, installDragRegions, installTauriBridge, isDragRegion, type TauriInternals } from './tauri_bridge.js';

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
    return { internals, calls, push: (data: unknown) => callbacks.get(7)!(data) };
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

    it('carries bytes as base64 both ways', async () => {
        const written: unknown[] = [];
        const tauri = fakeTauri((op, args) => {
            if (op === 'fs.writeFile') written.push(args[1]);
            return op === 'fs.readFile' ? { base64: 'AAEC/w==' } : null;
        });
        const bridge = createTauriBridge(tauri.internals);
        expect(await bridge.fs.readFile('/a')).toEqual(new Uint8Array([0, 1, 2, 255]));
        await bridge.fs.writeFile('/a', new Uint8Array([0, 1, 2, 255]));
        expect(written).toEqual([{ base64: 'AAEC/w==' }]);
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
        tauri.push({ index: 0, message: { type: 'deepLink', link: { type: 'zip', value: 'UEsDBA' } } });
        stop();
        tauri.push({ index: 1, message: { type: 'deepLink', link: { type: 'zip', value: 'later' } } });
        expect(links).toEqual([{ type: 'zip', value: 'UEsDBA' }]);
    });

    it('answers a flush of the host once the handler wrote the changes', async () => {
        const tauri = fakeTauri(() => null);
        const bridge = createTauriBridge(tauri.internals);
        const ops = () => tauri.calls.map(call => [call.args.op, call.args.args]);
        let finish = () => {};
        const written = new Promise<void>(resolve => (finish = resolve));
        const events: string[] = [];
        const stop = bridge.onFlush!(async () => {
            events.push('flush');
            await written;
            events.push('written');
        });
        expect(ops()).toEqual([['flush.attach', []]]);

        tauri.push({ index: 0, message: { type: 'flush', id: 3 } });
        await Promise.resolve();
        expect(events).toEqual(['flush']);
        expect(ops()).toEqual([['flush.attach', []]]);
        finish();
        await settle();
        expect(ops()).toEqual([['flush.attach', []], ['flush.done', [3]]]);
        expect(events).toEqual(['flush', 'written']);

        // Without a handler, and with one that fails, the host still gets its answer
        stop();
        tauri.push({ index: 1, message: { type: 'flush', id: 4 } });
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        bridge.onFlush!(async () => {
            throw new Error('the disk is full');
        });
        tauri.push({ index: 2, message: { type: 'flush', id: 5 } });
        await settle();
        expect(error).toHaveBeenCalledWith('Failed to flush before closing', new Error('the disk is full'));
        error.mockRestore();
        expect(ops()).toEqual([['flush.attach', []], ['flush.done', [3]], ['flush.done', [4]], ['flush.done', [5]]]);
    });

    it('installs itself only in the web view of Tauri and only once', () => {
        const tauri = fakeTauri(() => null);
        const scope = { __TAURI_INTERNALS__: tauri.internals } as unknown as typeof globalThis;
        installTauriBridge(scope);
        const installed = scope.dashqlHost;
        expect(installed?.kind).toBe('tauri');
        installTauriBridge(scope);
        expect(scope.dashqlHost).toBe(installed);
        const web = {} as typeof globalThis;
        installTauriBridge(web);
        expect(web.dashqlHost).toBeUndefined();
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
