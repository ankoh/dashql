import { afterEach, describe, expect, it, vi } from 'vitest';

import { TestLogger } from '@akohn/dashql/platform/testing/test_logger';
import { canInstallReleaseVersion, compareReleaseVersions, detectReleaseChannel, loadReleaseManifest, offeredReleaseChannels } from './web_version_check.js';

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('detectReleaseChannel', () => {
    it('classifies plain semver versions as stable', () => {
        expect(detectReleaseChannel('0.0.2')).toBe('stable');
        expect(detectReleaseChannel('1.2.3')).toBe('stable');
        expect(detectReleaseChannel('10.20.30')).toBe('stable');
    });

    it('classifies the prereleases of main as latest', () => {
        expect(detectReleaseChannel('0.0.2-latest.17.gabc1234')).toBe('latest');
        expect(detectReleaseChannel('1.2.3-latest.1.gabc1234')).toBe('latest');
    });

    it('classifies the prereleases of the pointer dev as dev, DashQL Dev', () => {
        expect(detectReleaseChannel('0.0.2-dev.17.gabc1234')).toBe('dev');
        // The prereleases of main from before the channel was part of the version
        expect(detectReleaseChannel('0.0.2-dev.17')).toBe('dev');
    });

    it('classifies any other prerelease as dev', () => {
        expect(detectReleaseChannel('0.0.3-stable.2.gabc1234')).toBe('dev');
        expect(detectReleaseChannel('0.0.3-rc.1')).toBe('dev');
    });
});

describe('offeredReleaseChannels', () => {
    it('offers DashQL Dev only to the builds of dev, the others stable and latest', () => {
        expect(offeredReleaseChannels('0.0.2-dev.17.gabc1234')).toEqual(['dev']);
        expect(offeredReleaseChannels('0.0.2-latest.17.gabc1234')).toEqual(['stable', 'latest']);
        expect(offeredReleaseChannels('0.0.2')).toEqual(['stable', 'latest']);
    });
});

describe('compareReleaseVersions', () => {
    const sign = (x: number) => (x < 0 ? -1 : x > 0 ? 1 : 0);

    it('orders by core version', () => {
        expect(sign(compareReleaseVersions('0.0.2', '0.0.3'))).toBe(-1);
        expect(sign(compareReleaseVersions('0.1.0', '0.0.9'))).toBe(1);
        expect(sign(compareReleaseVersions('1.0.0', '1.0.0'))).toBe(0);
    });

    it('ranks a release above its own prerelease', () => {
        expect(sign(compareReleaseVersions('0.0.3', '0.0.3-latest.1'))).toBe(1);
        expect(sign(compareReleaseVersions('0.0.3-latest.1', '0.0.3'))).toBe(-1);
    });

    it('orders prerelease iterations numerically', () => {
        expect(sign(compareReleaseVersions('0.0.3-latest.2', '0.0.3-latest.10'))).toBe(-1);
        expect(sign(compareReleaseVersions('0.0.3-latest.10', '0.0.3-latest.2'))).toBe(1);
    });

    it('treats an older stable as a downgrade from a newer latest build', () => {
        // Installing stable 0.0.2 while on latest 0.0.3-latest.5 must not be an upgrade
        expect(compareReleaseVersions('0.0.2', '0.0.3-latest.5')).toBeLessThan(0);
        // The latest build of the next core version is an upgrade over the current stable
        expect(compareReleaseVersions('0.0.3-latest.5', '0.0.2')).toBeGreaterThan(0);
    });
});

describe('canInstallReleaseVersion', () => {
    it('blocks switching from latest to an older stable release', () => {
        expect(canInstallReleaseVersion('0.0.12', '0.0.13-latest.5')).toBe(false);
    });

    it('allows switching from latest to the stable release of its core version', () => {
        expect(canInstallReleaseVersion('0.0.13', '0.0.13-latest.5')).toBe(true);
    });

    it('allows switching from stable to a newer latest build', () => {
        expect(canInstallReleaseVersion('0.0.13-latest.5', '0.0.12')).toBe(true);
    });

    it('blocks switching from stable to an older latest build', () => {
        expect(canInstallReleaseVersion('0.0.13-latest.5', '0.0.13')).toBe(false);
    });

    it('blocks same-channel downgrades and reinstalls', () => {
        expect(canInstallReleaseVersion('0.0.11', '0.0.12')).toBe(false);
        expect(canInstallReleaseVersion('0.0.12', '0.0.12')).toBe(false);
    });

    it('lets DashQL Dev follow its feed to any other version, also an older one', () => {
        expect(canInstallReleaseVersion('0.0.13-dev.4.gaaa', '0.0.13-dev.5.gbbb')).toBe(true);
        expect(canInstallReleaseVersion('0.0.13-dev.5.gccc', '0.0.13-dev.5.gbbb')).toBe(true);
        expect(canInstallReleaseVersion('0.0.13-dev.5.gbbb', '0.0.13-dev.5.gbbb')).toBe(false);
    });
});

describe('loadReleaseManifest', () => {
    it('bypasses the browser cache for mutable channel manifests', async () => {
        const manifest = {
            release_id: 'release-id',
            pub_date: '2026-08-30T12:26:06Z',
            version: '0.0.8',
            git_commit_hash: 'e0e35fe',
            git_commit_url: 'https://github.com/ankoh/dashql/tree/e0e35fe',
            update_manifest_url: 'https://get.dashql.app/releases/0.0.8/update.json',
            bundles: [],
        };
        const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(manifest)));
        vi.stubGlobal('fetch', fetch);
        const url = new URL('https://get.dashql.app/stable.json');

        await loadReleaseManifest('stable', url, new TestLogger());

        expect(fetch).toHaveBeenCalledWith(url, {cache: 'no-store'});
    });
});
