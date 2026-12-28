import * as React from 'react';

import { useLogger } from '../logger_provider.js';
import { awaitAndSet, Result } from '../../utils/result.js';
import { Logger, stringifyError } from '@akohn/dashql/platform/logger/logger';
import { createTrace } from '@akohn/dashql/platform/logger/trace_context';
import { DASHQL_DEV_RELEASE_MANIFEST, DASHQL_LATEST_RELEASE_MANIFEST, DASHQL_STABLE_RELEASE_MANIFEST } from '../../globals.js';
import { VersionCheckProvider, VersionCheckStatusCode, useVersionCheckRefreshState, type VersionCheckState } from './version_check.js';

const LOG_CTX = "version_check";

type Props = {
    /// The version of the app, it decides which channels are offered
    version: string;
    children: React.ReactElement;
};

/// A release bundle
export interface ReleaseBundle {
    url: URL;
    signature: string | null;
    name: string;
    bundle_type: string;
    targets: string[];
}

/// A release manifest
export interface ReleaseManifest {
    release_id: string;
    pub_date: Date;
    version: string;
    git_commit_hash: string;
    git_commit_url: string;
    update_manifest_url: string;
    bundles: ReleaseBundle[];
}

/// A release manifest as JSON, the parsing turns its date and the URLs of its bundles into objects in place
interface ReleaseManifestJson extends Omit<ReleaseManifest, 'pub_date' | 'bundles'> {
    pub_date: string | Date;
    bundles: (Omit<ReleaseBundle, 'url'> & { url: string | URL })[];
}

function parseReleaseManifest(raw: ReleaseManifestJson): ReleaseManifest {
    if (raw.pub_date) {
        raw.pub_date = new Date(Date.parse(String(raw.pub_date)));
    }
    for (const bundle of raw.bundles) {
        bundle.url = new URL(bundle.url);
    }
    return raw as ReleaseManifest;
}

/// A release channel. dev is DashQL Dev, an app of its own beside DashQL (packages/dashql-tauri/src/edition.rs)
export type ReleaseChannel = "stable" | "latest" | "dev";

/// Detect the release channel of an installed version from its version scheme.
///
/// The one rule of `bazel/versioning.bzl`: none is stable, the first prerelease identifier `latest` is latest, any other
/// prerelease is dev: `0.0.20`, `0.0.21-latest.125.ged768a7d4`, `0.0.21-dev.125.ged768a7d4`. The prereleases from
/// before the channel was part of the version, `0.0.20-dev.125`, are dev as well.
export function detectReleaseChannel(version: string): ReleaseChannel {
    const dash = version.indexOf("-");
    if (dash < 0) {
        return "stable";
    }
    return version.slice(dash + 1).split(".")[0] === "latest" ? "latest" : "dev";
}

/// The release manifests of the channels
export const RELEASE_MANIFESTS: Record<ReleaseChannel, URL> = {
    stable: DASHQL_STABLE_RELEASE_MANIFEST,
    latest: DASHQL_LATEST_RELEASE_MANIFEST,
    dev: DASHQL_DEV_RELEASE_MANIFEST,
};

/// The channels that a version offers. DashQL Dev is an app of its own that stays on its channel, and dev.dashql.app
/// offers only DashQL Dev. DashQL switches between stable and latest
export function offeredReleaseChannels(version: string): ReleaseChannel[] {
    return detectReleaseChannel(version) === "dev" ? ["dev"] : ["stable", "latest"];
}

interface ParsedVersion {
    major: number;
    minor: number;
    patch: number;
    prerelease: string | null;
}

function parseVersion(version: string): ParsedVersion {
    const [core, prerelease] = version.split("-", 2);
    const [major, minor, patch] = core.split(".").map(x => parseInt(x, 10) || 0);
    return { major, minor, patch, prerelease: prerelease ?? null };
}

/// Compare the dot-separated identifiers of two semver prerelease strings (e.g. "dev.5").
function comparePrerelease(a: string, b: string): number {
    const as = a.split(".");
    const bs = b.split(".");
    const n = Math.max(as.length, bs.length);
    for (let i = 0; i < n; ++i) {
        const ai = as[i];
        const bi = bs[i];
        // A smaller set of prerelease fields has lower precedence
        if (ai === undefined) return -1;
        if (bi === undefined) return 1;
        const aNum = /^\d+$/.test(ai);
        const bNum = /^\d+$/.test(bi);
        if (aNum && bNum) {
            const x = parseInt(ai, 10);
            const y = parseInt(bi, 10);
            if (x !== y) return x < y ? -1 : 1;
        } else if (aNum !== bNum) {
            // Numeric identifiers always have lower precedence than non-numeric ones
            return aNum ? -1 : 1;
        } else if (ai !== bi) {
            return ai < bi ? -1 : 1;
        }
    }
    return 0;
}

/// Compare two release versions following semver precedence.
/// Returns a negative number if `a < b`, zero if equal, and a positive number if `a > b`.
export function compareReleaseVersions(a: string, b: string): number {
    const pa = parseVersion(a);
    const pb = parseVersion(b);
    if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
    if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
    if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
    // Equal core version: a build without a prerelease suffix outranks a prerelease of the same core
    if (pa.prerelease == null && pb.prerelease == null) return 0;
    if (pa.prerelease == null) return 1;
    if (pb.prerelease == null) return -1;
    return comparePrerelease(pa.prerelease, pb.prerelease);
}

/// Whether a release should be offered for installation. Installs only move forward, also across
/// channels: a newer latest build may have migrated the local storage to a schema an older stable cannot read.
/// DashQL Dev follows the feed of its channel instead, which the pointer dev can move to an older commit: on its storage
/// of its own it installs any other version.
export function canInstallReleaseVersion(targetVersion: string, currentVersion: string): boolean {
    if (detectReleaseChannel(currentVersion) === "dev") {
        return targetVersion !== currentVersion;
    }
    return compareReleaseVersions(targetVersion, currentVersion) > 0;
}

/// Load the release manifest
export async function loadReleaseManifest(channel: ReleaseChannel, url: URL, logger: Logger): Promise<ReleaseManifest> {
    const traced = logger.withTrace(createTrace());
    const start = performance.now();
    traced.info(`Fetching release manifest`, { "channel": channel }, LOG_CTX);
    try {
        // Fetch the release manifest
        const manifestRequest = await fetch(url, {cache: "no-store"});
        const manifestRaw = (await manifestRequest.json());
        const manifest = parseReleaseManifest(manifestRaw);
        // Set release manifest
        const end = performance.now();
        traced.info(`Fetched release manifest`, { "channel": channel, "duration": Math.floor(end - start).toString() }, LOG_CTX);
        return manifest;
    } catch (e) {
        const end = performance.now();
        traced.warn(`Failed to fetch release manifest`, { "channel": channel, "duration": Math.floor(end - start).toString(), "error": stringifyError(e) }, LOG_CTX);
        throw e;
    }
}

export const WebVersionCheck: React.FC<Props> = (props: Props) => {
    const logger = useLogger();

    const { version } = props;
    const [releases, setReleases] = React.useState<Record<ReleaseChannel, Result<ReleaseManifest> | null>>({ stable: null, latest: null, dev: null });

    const check = React.useCallback(async () => {
        await Promise.all(offeredReleaseChannels(version).map(channel => awaitAndSet(
            loadReleaseManifest(channel, RELEASE_MANIFESTS[channel], logger),
            release => setReleases(current => ({ ...current, [channel]: release })),
        )));
    }, [logger, version]);
    const refresh = useVersionCheckRefreshState(check);

    // The web installs no updates, it only shows the releases
    const state = React.useMemo<VersionCheckState>(() => ({
        status: VersionCheckStatusCode.Disabled,
        refresh,
        installation: null,
        stable: { release: releases.stable, update: null },
        latest: { release: releases.latest, update: null },
        dev: { release: releases.dev, update: null },
    }), [refresh, releases]);
    return <VersionCheckProvider value={state}>{props.children}</VersionCheckProvider>;
};
