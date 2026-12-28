import * as React from 'react';

import { RESULT_ERROR, RESULT_OK, Result } from '../../utils/result.js';
import { useLogger } from '../logger_provider.js';
import {
    InstallableUpdate,
    InstallationState,
    InstallationStatusCode,
    VersionCheckProvider,
    VersionCheckState,
    VersionCheckStatusCode,
    useVersionCheckRefreshState,
} from './version_check.js';
import { detectReleaseChannel, loadReleaseManifest, offeredReleaseChannels, RELEASE_MANIFESTS, ReleaseChannel, ReleaseManifest } from './web_version_check.js';
import { DASHQL_VERSION } from '../../globals.js';

type Props = {children: React.ReactElement};

type PerChannel<T> = Record<ReleaseChannel, T>;

const NOTHING_PER_CHANNEL = {stable: null, latest: null, dev: null};

export const NativeVersionCheck: React.FC<Props> = ({children}) => {
    const logger = useLogger();
    const bridge = globalThis.dashqlHost!.updates!;
    const activeChannel = detectReleaseChannel(DASHQL_VERSION);
    const channels = React.useMemo(() => offeredReleaseChannels(DASHQL_VERSION), []);
    const [status, setStatus] = React.useState<VersionCheckStatusCode>(VersionCheckStatusCode.Unknown);
    const [installation, setInstallation] = React.useState<InstallationState | null>(null);
    const [releases, setReleases] = React.useState<PerChannel<Result<ReleaseManifest> | null>>(NOTHING_PER_CHANNEL);
    const [updates] = React.useState<PerChannel<InstallableUpdate>>(() => ({
        stable: {download: async () => await bridge.download('stable')},
        latest: {download: async () => await bridge.download('latest')},
        dev: {download: async () => await bridge.download('dev')},
    }));
    const [found, setFound] = React.useState<PerChannel<Result<InstallableUpdate | null> | null>>(NOTHING_PER_CHANNEL);
    const setRelease = React.useCallback((channel: ReleaseChannel, release: Result<ReleaseManifest>) => {
        setReleases(current => ({...current, [channel]: release}));
    }, []);
    const setUpdate = (channel: ReleaseChannel, update: Result<InstallableUpdate | null>) => {
        setFound(current => ({...current, [channel]: update}));
    };

    const applyStatus = React.useEffectEvent((next: DashQLHostUpdateStatus) => {
        switch (next.status) {
            case 'disabled':
                setStatus(VersionCheckStatusCode.Disabled);
                setUpdate(activeChannel, {type: RESULT_OK, value: null});
                break;
            case 'checking':
                setStatus(VersionCheckStatusCode.Unknown);
                break;
            case 'up-to-date':
                setStatus(VersionCheckStatusCode.UpToDate);
                setUpdate(next.channel, {type: RESULT_OK, value: null});
                break;
            case 'available':
                setStatus(VersionCheckStatusCode.UpdateAvailable);
                setUpdate(next.channel, {type: RESULT_OK, value: {...updates[next.channel], version: next.version}});
                break;
            case 'downloading':
                setStatus(VersionCheckStatusCode.UpdateInstalling);
                setInstallation({
                    channel: next.channel,
                    statusCode: InstallationStatusCode.InProgress,
                    totalBytes: next.total,
                    loadedBytes: next.transferred,
                    error: null,
                });
                break;
            case 'downloaded':
                setStatus(VersionCheckStatusCode.RestartPending);
                setInstallation({
                    channel: next.channel,
                    statusCode: InstallationStatusCode.RestartPending,
                    totalBytes: null,
                    loadedBytes: 0,
                    error: null,
                });
                break;
            case 'error': {
                const error = new Error(next.message);
                setStatus(VersionCheckStatusCode.UpdateFailed);
                setUpdate(next.channel, {type: RESULT_ERROR, error});
                setInstallation((current) => current === null ? null : {
                    ...current,
                    statusCode: InstallationStatusCode.Failed,
                    error,
                });
                break;
            }
        }
    });

    const check = React.useCallback(async () => {
        await Promise.all([
            ...channels.map(channel => loadReleaseManifest(channel, RELEASE_MANIFESTS[channel], logger)
                .then(value => setRelease(channel, {type: RESULT_OK, value}))
                .catch(error => setRelease(channel, {type: RESULT_ERROR, error}))),
            bridge.check()
                .then(applyStatus)
                .catch(error => applyStatus({status: 'error', channel: activeChannel, message: String(error)})),
        ]);
    }, [bridge, logger, activeChannel, channels, setRelease]);
    const refresh = useVersionCheckRefreshState(check);

    React.useEffect(() => {
        const unsubscribe = bridge.onStatus(applyStatus);
        void bridge.getStatus().then(applyStatus);
        return unsubscribe;
    }, [bridge]);

    // The bridge checks only the active channel. Between stable and latest the other channel offers its update by its
    // release manifest, DashQL Dev offers no other channel
    const state = React.useMemo<VersionCheckState>(() => ({
        status,
        refresh,
        installation,
        stable: {
            release: releases.stable,
            update: found.stable ?? (activeChannel === 'latest' ? {type: RESULT_OK, value: updates.stable} : null),
        },
        latest: {
            release: releases.latest,
            update: found.latest ?? (activeChannel === 'stable' ? {type: RESULT_OK, value: updates.latest} : null),
        },
        dev: {release: releases.dev, update: found.dev},
    }), [status, refresh, installation, releases, found, activeChannel, updates]);
    return <VersionCheckProvider value={state}>{children}</VersionCheckProvider>;
};
