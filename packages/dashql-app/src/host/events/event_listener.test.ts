import { afterEach, describe, expect, it, vi } from 'vitest';

import { APP_EVENT_POST_MESSAGE_KIND, SETUP_DRIVE_FILE, SETUP_WORKBOOK, SETUP_WORKBOOK_URL, type SetupEventVariant } from './event.js';
import { parseClipboardSetup, PlatformEventListener, readWorkbookUrlParameter, type DeepLinkBridge } from './event_listener.js';
import { TestLogger } from '@akohn/dashql/platform/testing/test_logger';
import { encodeWorkbookAppEvent } from '../../tests/mocks/app_events.js';

describe('PlatformEventListener clipboard events', () => {
    /// The listeners of a test, disposed after it also when it fails, a listener left behind gets the pastes of the
    /// files after it
    const listeners: PlatformEventListener[] = [];
    function createListener(): PlatformEventListener {
        const listener = new PlatformEventListener(new TestLogger());
        listeners.push(listener);
        return listener;
    }
    afterEach(() => {
        for (const listener of listeners.splice(0)) listener.dispose();
    });

    function paste(text: string) {
        const preventDefault = vi.fn();
        const stopPropagation = vi.fn();
        const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
        Object.defineProperties(event, {
            clipboardData: { value: { getData: () => text } },
            preventDefault: { value: preventDefault },
            stopPropagation: { value: stopPropagation },
        });
        document.dispatchEvent(event);
        return { preventDefault, stopPropagation };
    }

    it('hands over a link to a file in a drive and ignores one without a file', () => {
        const listener = createListener();
        const events: SetupEventVariant[] = [];
        listener.subscribeSetupEvents(event => events.push(event));
        const link = parseClipboardSetup('https://dashql.app/?drive=google%3Aabc');
        expect(link).toEqual({ type: 'drive', value: 'google:abc' });
        expect(listener.dispatchLink(link!, 'test')).toBe(true);
        expect(events).toEqual([{ type: SETUP_DRIVE_FILE, value: { provider: 'google', fileId: 'abc' } }]);
        expect(listener.dispatchLink({ type: 'drive', value: 'google' }, 'test')).toBe(false);
        expect(events).toHaveLength(1);
    });

    it.each([
        'dashql://localhost?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json',
        'https://dashql.app/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json',
        'https://stable.dashql.app/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json',
        'https://dev.dashql.app/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json',
        'http://localhost:9002/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json',
        'https://dashql.app/?notebook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json',
    ])('accepts a workbook link from %s', link => {
        expect(parseClipboardSetup(link)).toEqual({
            type: 'workbook',
            value: 'https://example.com/dashql-workbook.json',
        });
    });

    it.each([
        'https://example.com/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json',
        'http://dashql.app/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json',
        'http://stable.dashql.app/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json',
        'http://dev.dashql.app/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json',
        'https://other.dashql.app/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json',
        'http://localhost:9003/?workbook=https%3A%2F%2Fexample.com%2Fdashql-workbook.json',
    ])('rejects an app link from an untrusted origin: %s', link => {
        expect(parseClipboardSetup(link)).toBeNull();
    });

    it('dispatches a workbook setup event from a pasted app URL', async () => {
        const listener = createListener();
        const setupEvents: SetupEventVariant[] = [];
        listener.subscribeSetupEvents(event => setupEvents.push(event));
        await listener.setup();

        const { preventDefault, stopPropagation } = paste(
            'http://localhost:9002/?workbook=http://localhost:9002/static/examples/workbooks/explain/dashql-workbook.json',
        );

        expect(setupEvents).toEqual([{
            type: SETUP_WORKBOOK_URL,
            value: 'http://localhost:9002/static/examples/workbooks/explain/dashql-workbook.json',
        }]);
        expect(preventDefault).toHaveBeenCalledOnce();
        expect(stopPropagation).toHaveBeenCalledOnce();
    });

    it('dispatches the workbook ZIP of a pasted link that carries it in the zip parameter', async () => {
        const listener = createListener();
        const setupEvents: SetupEventVariant[] = [];
        listener.subscribeSetupEvents(event => setupEvents.push(event));
        await listener.setup();

        expect(parseClipboardSetup('dashql://localhost?zip=UEsDBA')).toEqual({ type: 'zip', value: 'UEsDBA' });
        const { preventDefault } = paste('https://dashql.app/?zip=UEsDBA');

        expect(setupEvents).toEqual([{ type: SETUP_WORKBOOK, value: new Uint8Array([80, 75, 3, 4]) }]);
        expect(preventDefault).toHaveBeenCalledOnce();
    });

    it('hands a pasted link with an invalid workbook ZIP to the fallback subscribers', async () => {
        const listener = createListener();
        const setupEvents: SetupEventVariant[] = [];
        const fallbackPastes: string[] = [];
        listener.subscribeSetupEvents(event => setupEvents.push(event));
        listener.subscribeFallbackPasteEvents(text => fallbackPastes.push(text));
        await listener.setup();

        paste('https://dashql.app/?zip=not*base64');

        expect(setupEvents).toEqual([]);
        expect(fallbackPastes).toEqual(['https://dashql.app/?zip=not*base64']);
    });

    it('dispatches unhandled pasted text to fallback subscribers without trimming it', async () => {
        const listener = createListener();
        const fallbackPastes: string[] = [];
        const handler = (text: string) => fallbackPastes.push(text);
        const unsubscribe = listener.subscribeFallbackPasteEvents(handler);
        await listener.setup();

        const { preventDefault, stopPropagation } = paste('  query plan\n');

        expect(fallbackPastes).toEqual(['  query plan\n']);
        expect(preventDefault).toHaveBeenCalledOnce();
        expect(stopPropagation).toHaveBeenCalledOnce();

        unsubscribe();
        paste('ignored');
        expect(fallbackPastes).toHaveLength(1);
    });

    it('sets up global listeners once and removes them on dispose', async () => {
        const add = vi.spyOn(document, 'addEventListener');
        const remove = vi.spyOn(document, 'removeEventListener');
        const listener = createListener();
        await listener.setup();
        await listener.setup();
        expect(add.mock.calls.filter(([type]) => type === 'paste')).toHaveLength(1);

        listener.dispose();
        listener.dispose();
        expect(remove.mock.calls.filter(([type]) => type === 'paste')).toHaveLength(1);
        add.mockRestore();
        remove.mockRestore();
    });

    it('delivers a setup event that arrived before the subscriber and stops after the unsubscribe', () => {
        const listener = createListener();
        listener.dispatchWorkbookUrl('https://example.com/a.json');
        const setupEvents: SetupEventVariant[] = [];
        const unsubscribe = listener.subscribeSetupEvents(event => setupEvents.push(event));
        expect(setupEvents).toEqual([{ type: SETUP_WORKBOOK_URL, value: 'https://example.com/a.json' }]);

        unsubscribe();
        listener.dispatchWorkbookUrl('https://example.com/b.json');
        expect(setupEvents).toHaveLength(1);
        // The queued event goes to the next subscriber
        listener.subscribeSetupEvents(event => setupEvents.push(event));
        expect(setupEvents[1]).toEqual({ type: SETUP_WORKBOOK_URL, value: 'https://example.com/b.json' });
    });
});

describe('PlatformEventListener links of older versions', () => {
    it('reads the workbook URL under the current and the legacy parameter', () => {
        expect(readWorkbookUrlParameter(new URLSearchParams('workbook=a'))).toBe('a');
        expect(readWorkbookUrlParameter(new URLSearchParams('notebook=b'))).toBe('b');
        expect(readWorkbookUrlParameter(new URLSearchParams('workbook=a&notebook=b'))).toBe('a');
        expect(readWorkbookUrlParameter(new URLSearchParams('data=c'))).toBeNull();
    });

    it('dispatches the workbook ZIP of an app event that embeds it as notebook', () => {
        const listener = new PlatformEventListener(new TestLogger());
        const setupEvents: SetupEventVariant[] = [];
        listener.subscribeSetupEvents(event => setupEvents.push(event));

        const zip = new Uint8Array([80, 75, 3, 4]);
        const event = listener.readAppEvent(encodeWorkbookAppEvent(zip), 'test');
        expect(event).not.toBeNull();
        listener.dispatchAppEvent(event!);

        expect(setupEvents).toEqual([{ type: SETUP_WORKBOOK, value: zip }]);
    });
});

describe('PlatformEventListener OAuth redirects', () => {
    const redirect = (code: string) => ({ oauthRedirect: { code, state: {} } }) as unknown as Parameters<PlatformEventListener['dispatchAppEvent']>[0];

    it('resolves the accepted redirect of an app event', async () => {
        const listener = new PlatformEventListener(new TestLogger());
        const waiting = listener.waitForOAuthRedirect(new AbortController().signal, data => data.code === 'mine');
        listener.dispatchAppEvent(redirect('other'));
        listener.dispatchAppEvent(redirect('mine'));
        await expect(waiting).resolves.toMatchObject({ code: 'mine' });
    });

    it('rejects a second listener', async () => {
        const listener = new PlatformEventListener(new TestLogger());
        void listener.waitForOAuthRedirect(new AbortController().signal);
        await expect(listener.waitForOAuthRedirect(new AbortController().signal)).rejects.toThrow('duplicate oauth listener');
    });

    it('rejects an aborted wait and accepts a new listener afterwards', async () => {
        const listener = new PlatformEventListener(new TestLogger());
        const abort = new AbortController();
        const waiting = listener.waitForOAuthRedirect(abort.signal);
        abort.abort();
        await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });

        const next = listener.waitForOAuthRedirect(new AbortController().signal);
        listener.dispatchAppEvent(redirect('code'));
        await expect(next).resolves.toMatchObject({ code: 'code' });
    });

    it('rejects a wait on an aborted signal without registering it', async () => {
        const listener = new PlatformEventListener(new TestLogger());
        const abort = new AbortController();
        abort.abort();
        await expect(listener.waitForOAuthRedirect(abort.signal)).rejects.toMatchObject({ name: 'AbortError' });

        const next = listener.waitForOAuthRedirect(new AbortController().signal);
        listener.dispatchAppEvent(redirect('code'));
        await expect(next).resolves.toMatchObject({ code: 'code' });
    });
});


describe('PlatformEventListener messages', () => {
    let listener: PlatformEventListener | null = null;
    afterEach(() => {
        listener?.dispose();
        listener = null;
    });

    it('dispatches the app events that the window of the app posts', async () => {
        listener = new PlatformEventListener(new TestLogger());
        const events: SetupEventVariant[] = [];
        listener.subscribeSetupEvents(event => events.push(event));
        await listener.setup();
        const zip = new Uint8Array([80, 75, 3, 4]);
        const message = (data: unknown, origin = window.location.origin) => window.dispatchEvent(new MessageEvent('message', { data, origin }));

        message({ kind: 'devtools', data: 'x' });
        message({ kind: APP_EVENT_POST_MESSAGE_KIND, data: encodeWorkbookAppEvent(zip) }, 'https://evil.example');
        expect(events).toEqual([]);
        message({ kind: APP_EVENT_POST_MESSAGE_KIND, data: encodeWorkbookAppEvent(zip) });
        expect(events).toEqual([{ type: SETUP_WORKBOOK, value: zip }]);
    });
});

describe('PlatformEventListener deep links', () => {
    type DeepLink = { type: 'event' | 'workbook' | 'zip'; value: string };
    let listener: PlatformEventListener | null = null;
    afterEach(() => {
        listener?.dispose();
        listener = null;
    });

    /// A bridge that hands out the initial deep links and records the deep link subscription
    function deepLinks(initial: DeepLink[]) {
        const bridge = {
            listener: null as ((link: DeepLink) => void) | null,
            unsubscribe: vi.fn(),
            getInitialDeepLinks: async () => initial,
            onDeepLink: (listener: (link: DeepLink) => void) => {
                bridge.listener = listener;
                return bridge.unsubscribe;
            },
        };
        return bridge;
    }

    it('dispatches the initial and later deep links and unsubscribes on dispose', async () => {
        const bridge = deepLinks([{ type: 'workbook', value: 'https://dashql.app/?workbook=abc' }]);
        listener = new PlatformEventListener(new TestLogger(), bridge satisfies DeepLinkBridge);
        const events: SetupEventVariant[] = [];
        listener.subscribeSetupEvents(event => events.push(event));
        await listener.setup();
        expect(events).toEqual([{ type: SETUP_WORKBOOK_URL, value: 'https://dashql.app/?workbook=abc' }]);

        const zip = new Uint8Array([80, 75, 3, 4]);
        bridge.listener!({ type: 'event', value: encodeWorkbookAppEvent(zip) });
        expect(events[1]).toEqual({ type: SETUP_WORKBOOK, value: zip });

        listener.dispose();
        expect(bridge.unsubscribe).toHaveBeenCalledOnce();
    });
});
