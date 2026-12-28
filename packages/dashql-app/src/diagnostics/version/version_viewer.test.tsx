import * as React from 'react';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Logger } from '@akohn/dashql/platform/logger/logger';
import { AgentDesktopNotice } from '../../agent/agent_desktop_notice.js';
import { DASHQL_VERSION } from '../../globals.js';
import { LoggerProvider, useLogger } from '../../host/logger_provider.js';
import { NativeVersionCheck } from '../../host/version/native_version_check.js';
import { useVersionCheck, type VersionCheckState } from '../../host/version/version_check.js';
import { detectReleaseChannel, WebVersionCheck } from '../../host/version/web_version_check.js';
import { VERSION_CHECK_INTERVAL_MS, VersionInfoOverlay } from './version_viewer.js';

const manifest = {
    release_id: 'release-id',
    pub_date: '2026-08-30T12:26:06Z',
    version: '0.0.8',
    git_commit_hash: 'e0e35fe',
    git_commit_url: 'https://github.com/ankoh/dashql/tree/e0e35fe',
    update_manifest_url: 'https://get.dashql.app/releases/0.0.8/update.json',
    bundles: [],
};

function renderAnchor(props: object) {
    return <button {...props}>Version</button>;
}

function LoggerProbe(props: {onLogger: (logger: Logger) => void}) {
    props.onLogger(useLogger());
    return null;
}

function CheckState(props: {onRender: (state: VersionCheckState) => void}) {
    props.onRender(useVersionCheck());
    return null;
}

/// The releases of a check, every check sets new ones for its channels
const releases = (state: VersionCheckState | null) => [state?.stable.release, state?.latest.release, state?.dev.release];

describe('VersionInfoOverlay', () => {
    let container: HTMLDivElement;
    let root: Root;
    let now: number;
    let fetchManifest: ReturnType<typeof vi.fn>;
    /// The version check that the last render showed
    let shown: VersionCheckState | null;
    let logger: Logger;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        now = 1000;
        shown = null;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        fetchManifest = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify(manifest))));
        vi.stubGlobal('fetch', fetchManifest);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    /// Render the overlay, returns the check that showed before
    async function render(open: boolean, native = false, webVersion = '0.0.8'): Promise<VersionCheckState | null> {
        const before = shown;
        const content = (
            <>
                <LoggerProbe onLogger={next => { logger = next; }} />
                <CheckState onRender={state => { shown = state; }} />
                <AgentDesktopNotice />
                <VersionInfoOverlay isOpen={open} onClose={() => {}} renderAnchor={renderAnchor} />
            </>
        );
        await act(async () => {
            root.render(
                <LoggerProvider>
                    {native
                        ? <NativeVersionCheck>{content}</NativeVersionCheck>
                        : <WebVersionCheck version={webVersion}>{content}</WebVersionCheck>}
                </LoggerProvider>,
            );
        });
        return before;
    }

    /// Wait until the checks that started after the check that showed before have ended and rendered. A check sets
    /// the releases of its channels in the task in which it ends, after it started refreshing, and the refresh ends
    /// with the last check.
    async function settleRefresh(before: VersionCheckState | null) {
        await waitForRender(() => {
            expect(shown?.refresh?.isRefreshing).toBe(false);
            expect(releases(shown).some((release, i) => release != null && release !== releases(before)[i])).toBe(true);
        });
    }

    it('checks on first open, then only after the check interval since the overlay last checked', async () => {
        const initial = await render(false);
        // A check fetches the manifest of every channel
        const perCheck = fetchManifest.mock.calls.length;
        expect(perCheck).toBeGreaterThan(0);
        await settleRefresh(initial);

        const closed = await render(true);
        expect(fetchManifest).toHaveBeenCalledTimes(2 * perCheck);
        await settleRefresh(closed);

        await render(false);
        now += VERSION_CHECK_INTERVAL_MS - 1;
        await render(true);
        expect(fetchManifest).toHaveBeenCalledTimes(2 * perCheck);

        await render(false);
        now += 1;
        await render(true);
        expect(fetchManifest).toHaveBeenCalledTimes(3 * perCheck);
    });

    it('shows a busy indicator until both channels finish and ignores overlapping clicks', async () => {
        await settleRefresh(await render(false));
        const perCheck = fetchManifest.mock.calls.length;
        let resolveStable!: (response: Response) => void;
        let resolveLatest!: (response: Response) => void;
        fetchManifest
            .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveStable = resolve; }))
            .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveLatest = resolve; }));

        await render(true);
        const refreshButton = () => document.querySelector<HTMLButtonElement>('[data-testid="version-check-refresh"]');
        // The check of the overlay starts refreshing in an effect
        await waitForRender(() => expect(refreshButton()?.getAttribute('aria-disabled'), 'busy while both channels load').toBe('true'));
        expect(fetchManifest).toHaveBeenCalledTimes(2 * perCheck);

        act(() => refreshButton()!.click());
        expect(fetchManifest).toHaveBeenCalledTimes(2 * perCheck);

        const stableBefore = shown!.stable.release;
        await act(async () => resolveStable(new Response(JSON.stringify(manifest))));
        await waitForRender(() => expect(shown!.stable.release).not.toBe(stableBefore));
        expect(refreshButton()!.getAttribute('aria-disabled'), 'still busy after stable resolves').toBe('true');

        await act(async () => resolveLatest(new Response(JSON.stringify(manifest))));
        await waitForRender(() => expect(refreshButton()!.getAttribute('aria-disabled'), 'idle after the latest manifest resolves').not.toBe('true'));
        const idle = shown;
        act(() => refreshButton()!.click());
        expect(fetchManifest).toHaveBeenCalledTimes(3 * perCheck);
        await settleRefresh(idle);
        await render(false);
        await render(true);
        expect(fetchManifest).toHaveBeenCalledTimes(3 * perCheck);
    });

    it.each([
        ['0.0.9-dev.3.gabc1234', ['dev'], 'dev'],
        ['0.0.9-latest.3.gabc1234', ['stable', 'latest'], 'stable'],
        ['0.0.8', ['stable', 'latest'], 'stable'],
    ])('offers the web app %s the disk images of %j', async (version, channels, noticeChannel) => {
        const dmg = (channel: string) => `https://get.dashql.app/${channel}.dmg`;
        fetchManifest.mockImplementation((url: URL) => {
            const channel = url.pathname.slice(1).replace('.json', '');
            const bundles = [{ url: dmg(channel), signature: null, name: `${channel}.dmg`, bundle_type: 'Dmg', targets: [] }];
            return Promise.resolve(new Response(JSON.stringify({ ...manifest, bundles })));
        });
        await settleRefresh(await render(true, false, version));

        const fetched = new Set(fetchManifest.mock.calls.map(([url]) => String(url)));
        expect([...fetched]).toEqual(channels.map(channel => `https://get.dashql.app/${channel}.json`));
        for (const channel of ['stable', 'latest', 'dev']) {
            expect(document.body.textContent!.includes(`${channel}.dmg`), channel).toBe(channels.includes(channel));
        }
        expect(container.querySelector('[data-testid="composer-agent-download"]')!.getAttribute('href')).toBe(dmg(noticeChannel));
    });

    it('rechecks the updater of the host on first open and after the check interval', async () => {
        const status: DashQLHostUpdateStatus = {status: 'up-to-date', channel: 'stable', version: '0.0.8'};
        const check = vi.fn().mockResolvedValue(status);
        vi.stubGlobal('dashqlHost', {
            updates: {
                check,
                getStatus: () => Promise.resolve(status),
                onStatus: () => () => {},
            },
        });

        await settleRefresh(await render(false, true));
        expect(check).toHaveBeenCalledTimes(1);
        const perCheck = fetchManifest.mock.calls.length;

        const closed = await render(true, true);
        expect(check).toHaveBeenCalledTimes(2);
        expect(fetchManifest).toHaveBeenCalledTimes(2 * perCheck);

        await settleRefresh(closed);
        await render(false, true);
        now += VERSION_CHECK_INTERVAL_MS;
        await render(true, true);
        expect(check).toHaveBeenCalledTimes(3);
        expect(fetchManifest).toHaveBeenCalledTimes(3 * perCheck);
    });

    it('offers the update that the host found when the release manifest fails to load', async () => {
        const channel = detectReleaseChannel(DASHQL_VERSION);
        const status: DashQLHostUpdateStatus = {status: 'available', channel, version: '999.0.0'};
        // As for the Tauri app, whose origin get.dashql.app doesn't allow
        fetchManifest.mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')));
        const download = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('dashqlHost', {
            updates: {
                check: vi.fn().mockResolvedValue(status),
                getStatus: () => Promise.resolve(status),
                onStatus: () => () => {},
                download,
            },
        });

        await settleRefresh(await render(true, true));
        const install = () => Array.from(document.querySelectorAll('button')).find(candidate => candidate.textContent === 'Install');
        await vi.waitFor(() => expect(install()).toBeDefined());
        expect(container.ownerDocument.body.textContent).toContain('999.0.0');
        act(() => install()!.click());
        expect(download).toHaveBeenCalledWith(channel);
    });

    it('logs an update that fails to download as an error', async () => {
        const channel = detectReleaseChannel(DASHQL_VERSION);
        const status: DashQLHostUpdateStatus = {status: 'available', channel, version: '999.0.0'};
        fetchManifest.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({...manifest, version: '999.0.0'}))));
        const download = vi.fn().mockRejectedValue(new Error('disk full'));
        vi.stubGlobal('dashqlHost', {
            updates: {
                check: vi.fn().mockResolvedValue(status),
                getStatus: () => Promise.resolve(status),
                onStatus: () => () => {},
                download,
            },
        });

        await settleRefresh(await render(true, true));
        const error = vi.spyOn(logger, 'error');
        const install = () => Array.from(document.querySelectorAll('button')).find(candidate => candidate.textContent === 'Install');
        await vi.waitFor(() => expect(install()).toBeDefined());
        act(() => install()!.click());
        await vi.waitFor(() => expect(error).toHaveBeenCalledWith(
            'Failed to download the update',
            {error: expect.stringContaining('disk full')},
            'version_viewer',
        ));
        expect(download).toHaveBeenCalledTimes(1);
    });
});
