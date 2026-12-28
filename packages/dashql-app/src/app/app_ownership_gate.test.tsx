import * as React from 'react';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppOwnershipGate } from './app_ownership_gate.js';
import { useAppHandOver, useAppRestart, type AppRestart } from '../host/app_hand_over.js';
import { LoggerProvider } from '../host/logger_provider.js';
import type { AppOwnershipEnvironment } from '@akohn/dashql/platform/app_ownership';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

function App(props: { name: string; onHandOver: () => Promise<void> }) {
    useAppHandOver(props.onHandOver);
    return <div>{`app ${props.name}`}</div>;
}

/// The button that takes over the app
function findUseHereButton(container: HTMLElement): HTMLButtonElement {
    const button = container.querySelector<HTMLButtonElement>('[data-testid="app-take-over"]');
    if (button == null) {
        throw new Error('The page has no take over button');
    }
    return button;
}

/// Does the tab show that the app is open elsewhere?
function showsElsewhere(container: HTMLElement): boolean {
    return container.querySelector('[data-testid="app-elsewhere"]') != null;
}

describe('AppOwnershipGate', () => {
    const cleanups: Array<() => void> = [];

    afterEach(() => {
        for (const cleanup of cleanups.splice(0).reverse()) {
            cleanup();
        }
        document.body.inert = false;
    });

    /// Render the app in a browsing context that stands in for a tab
    function openTab(name: string, names: { lockName: string; channelName: string }, onHandOver: () => Promise<void>) {
        const frame = document.createElement('iframe');
        document.body.appendChild(frame);
        const tab = frame.contentWindow as Window & typeof globalThis;
        const environment: AppOwnershipEnvironment = { ...names, locks: tab.navigator.locks, openChannel: name => new tab.BroadcastChannel(name) };
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root: Root = createRoot(container);
        act(() => root.render(
            <MemoryRouter>
                <LoggerProvider>
                    <AppOwnershipGate environment={environment} leave={async () => { }}>
                        <App name={name} onHandOver={onHandOver} />
                    </AppOwnershipGate>
                </LoggerProvider>
            </MemoryRouter>,
        ));
        cleanups.push(() => {
            act(() => root.unmount());
            container.remove();
            frame.remove();
        });
        return container;
    }

    it('renders the app in one tab and moves it on request', async () => {
        const id = crypto.randomUUID();
        const names = { lockName: `dashql-test-app-${id}`, channelName: `dashql-test-app-${id}` };
        const events: string[] = [];

        const a = openTab('a', names, async () => { events.push('a stopped'); });
        await waitForRender(() => expect(a.textContent).toBe('app a'));
        const b = openTab('b', names, async () => { events.push('b stopped'); });
        await waitForRender(() => expect(showsElsewhere(b)).toBe(true));

        await act(async () => findUseHereButton(b).click());
        await waitForRender(() => expect(b.textContent).toBe('app b'));
        expect(showsElsewhere(a)).toBe(true);
        expect(events).toEqual(['a stopped']);

        // The first tab takes the app back
        await act(async () => findUseHereButton(a).click());
        await waitForRender(() => expect(a.textContent).toBe('app a'));
        expect(showsElsewhere(b)).toBe(true);
        expect(events).toEqual(['a stopped', 'b stopped']);
    });

    it('stops the writers before a restart leaves the app', async () => {
        const id = crypto.randomUUID();
        const environment: AppOwnershipEnvironment = {
            lockName: `dashql-test-app-${id}`,
            channelName: `dashql-test-app-${id}`,
            locks: navigator.locks,
            openChannel: name => new BroadcastChannel(name),
        };
        const events: string[] = [];
        let restart: AppRestart | null = null;
        function RestartingApp() {
            useAppHandOver(async () => { events.push('stopped'); });
            const appRestart = useAppRestart();
            // The gate may commit outside of act, publish the restart once the hand over hook is registered
            React.useEffect(() => { restart = appRestart; }, [appRestart]);
            return <div>app</div>;
        }
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root: Root = createRoot(container);
        act(() => root.render(
            <LoggerProvider>
                <AppOwnershipGate environment={environment} leave={async () => { events.push('left'); }}>
                    <RestartingApp />
                </AppOwnershipGate>
            </LoggerProvider>,
        ));
        cleanups.push(() => {
            act(() => root.unmount());
            container.remove();
        });
        await waitForRender(() => expect(restart).not.toBeNull());

        await act(async () => { await restart!(); });
        expect(events).toEqual(['stopped', 'left']);
        // A restart that installs an update leaves the app its own way
        await act(async () => { await restart!(async () => { events.push('installed'); }); });
        expect(events).toEqual(['stopped', 'left', 'stopped', 'installed']);
    });

    /// Render an app with an editor behind a gate that owns it
    async function openEditor(onHandOver: () => Promise<void>, leave: () => Promise<void>) {
        const id = crypto.randomUUID();
        const environment: AppOwnershipEnvironment = {
            lockName: `dashql-test-app-${id}`,
            channelName: `dashql-test-app-${id}`,
            locks: navigator.locks,
            openChannel: name => new BroadcastChannel(name),
        };
        const mounted = vi.fn();
        const published: { restart: AppRestart | null } = { restart: null };
        function EditorApp() {
            useAppHandOver(onHandOver);
            const restart = useAppRestart();
            React.useEffect(() => { mounted(); }, []);
            React.useEffect(() => { published.restart = restart; }, [restart]);
            return <textarea />;
        }
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root: Root = createRoot(container);
        act(() => root.render(
            <MemoryRouter>
                <LoggerProvider>
                    <AppOwnershipGate environment={environment} leave={leave}>
                        <EditorApp />
                    </AppOwnershipGate>
                </LoggerProvider>
            </MemoryRouter>,
        ));
        cleanups.push(() => {
            act(() => root.unmount());
            container.remove();
        });
        await waitForRender(() => expect(published.restart).not.toBeNull());
        const editor = container.querySelector('textarea')!;
        editor.focus();
        expect(document.activeElement).toBe(editor);
        return { container, editor, mounted, channelName: environment.channelName!, restart: published.restart! };
    }

    it('takes no input from the moment a restart stops the writers', async () => {
        const focused: (Element | null)[] = [];
        const app = await openEditor(async () => { focused.push(document.activeElement); }, async () => { });
        await act(async () => {
            await app.restart(async () => {
                // An edit would be lost while the update installs
                app.editor.focus();
                focused.push(document.activeElement);
            });
        });
        // The host quits soon after the install began
        app.editor.focus();
        focused.push(document.activeElement);
        expect(focused).toEqual([document.body, document.body, document.body]);
    });

    it('loads the app again when a restart fails to leave it', async () => {
        const events: string[] = [];
        const app = await openEditor(async () => { events.push('stopped'); }, async () => { events.push('reloaded'); });
        await act(async () => { await app.restart(async () => { throw new Error('the disk is full'); }).catch(() => { events.push('failed'); }); });
        expect(events).toEqual(['stopped', 'reloaded']);
    });

    it('keeps the app mounted without input while its writers stop for another tab', async () => {
        let stopped!: () => void;
        const app = await openEditor(() => new Promise<void>(resolve => { stopped = resolve; }), async () => { });
        const channel = new BroadcastChannel(app.channelName);
        cleanups.push(() => channel.close());
        channel.postMessage({ type: 'handoff', requester: 'other' });
        await waitForRender(() => expect(showsElsewhere(app.container)).toBe(true));
        // The same app, a second one would write into the storage that the other tab takes over
        expect(app.container.querySelector('textarea')).toBe(app.editor);
        expect(app.mounted).toHaveBeenCalledTimes(1);
        app.editor.focus();
        expect(document.activeElement).toBe(document.body);
        await act(async () => stopped());
        // The page offers to take the app back
        await waitForRender(() => expect(app.container.querySelector('textarea')).toBeNull());
        const button = findUseHereButton(app.container);
        button.focus();
        expect(document.activeElement).toBe(button);
    });
});
