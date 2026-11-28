import {type BrowserWindow, net} from "electron";
import electronUpdater, {type ProgressInfo, type UpdateInfo} from "electron-updater";
import {channelOf, HANDOFF_MANIFEST, type UpdateChannel, updateFeedUrlForChannel} from "./update_feed.js";

const {autoUpdater} = electronUpdater;

export type UpdateStatus =
    | {status: "disabled"}
    | {status: "checking"; channel: UpdateChannel}
    | {status: "up-to-date"; channel: UpdateChannel; version: string}
    | {status: "available"; channel: UpdateChannel; version: string; handoff: boolean}
    | {status: "downloading"; channel: UpdateChannel; version: string; transferred: number; total: number; handoff: boolean}
    | {status: "downloaded"; channel: UpdateChannel; version: string; handoff: boolean}
    | {status: "error"; channel: UpdateChannel; message: string};

export interface ElectronUpdater {
    check(channel?: UpdateChannel): Promise<UpdateStatus>;
    download(channel: UpdateChannel): Promise<void>;
    getStatus(): UpdateStatus;
    install(): void;
}

/// Does a feed offer the handoff to the Tauri app? The file is there once a release of the Tauri app takes over the
/// channel (tools/pack, `--tauri-handoff-zip-path`).
async function feedHasHandoff(feedUrl: string): Promise<boolean> {
    try {
        const response = await net.fetch(`${feedUrl}/${HANDOFF_MANIFEST}`, {method: "HEAD", cache: "no-store"});
        return response.ok;
    } catch {
        return false;
    }
}

/// The updater of the handoff test (--handoff-export-test): an update to the Tauri app is downloaded, the install only
/// calls `onInstall`. The page takes the path of a user, the Relaunch of the version overlay copies its storage.
export function createHandoffTestUpdater(currentVersion: string, onInstall: () => void): ElectronUpdater {
    const status: UpdateStatus = {status: "downloaded", channel: channelOf(currentVersion), version: "0.0.0-handoff-test", handoff: true};
    return {
        check: async () => status,
        download: async () => {},
        getStatus: () => status,
        install: onInstall,
    };
}

export function createElectronUpdater(
    currentVersion: string,
    window: () => BrowserWindow | null,
    hasHandoff: (feedUrl: string) => Promise<boolean> = feedHasHandoff,
): ElectronUpdater {
    let status: UpdateStatus = {status: "disabled"};
    let available: UpdateInfo | null = null;
    let availableChannel: UpdateChannel | null = null;
    const installedChannel = channelOf(currentVersion);
    let configuredChannel = installedChannel;
    // Does the configured feed hand off to the Tauri app (docs/wip/tauri_migration.md, phase 3)? Its update is the
    // Tauri app, which starts without the storage of this app: the page copies the storage into the handoff folder
    // before it installs, and the app installs it only then, never when it quits.
    let configuredHandoff = false;

    const publish = (next: UpdateStatus): UpdateStatus => {
        status = next;
        const target = window();
        if (target !== null && !target.isDestroyed()) target.webContents.send("dashql:update-status", next);
        return next;
    };

    const configure = async (channel: UpdateChannel) => {
        const feedUrl = updateFeedUrlForChannel(channel, process.arch);
        const handoff = await hasHandoff(feedUrl);
        configuredChannel = channel;
        configuredHandoff = handoff;
        // Selects the manifest of the feed, handoff-mac.yml or latest-mac.yml, this is not our release channel. Setting
        // it allows downgrades, hence before allowDowngrade.
        autoUpdater.channel = handoff ? "handoff" : "latest";
        autoUpdater.autoInstallOnAppQuit = !handoff;
        autoUpdater.allowPrerelease = channel === "latest";
        // Never downgrade, also not when switching channels. A newer latest build may have migrated the
        // local storage to a schema an older stable cannot read.
        autoUpdater.allowDowngrade = false;
        autoUpdater.setFeedURL({provider: "generic", url: feedUrl});
    };

    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.channel = "latest";
    autoUpdater.allowDowngrade = false;
    autoUpdater.on("checking-for-update", () => publish({status: "checking", channel: configuredChannel}));
    autoUpdater.on("update-available", (info) => {
        available = info;
        availableChannel = configuredChannel;
        publish({status: "available", channel: configuredChannel, version: info.version, handoff: configuredHandoff});
    });
    autoUpdater.on("update-not-available", (info) => {
        available = null;
        availableChannel = null;
        publish({status: "up-to-date", channel: configuredChannel, version: info.version});
    });
    autoUpdater.on("download-progress", (progress: ProgressInfo) => publish({
        status: "downloading",
        channel: configuredChannel,
        version: available?.version ?? "",
        transferred: progress.transferred,
        total: progress.total,
        handoff: configuredHandoff,
    }));
    autoUpdater.on("update-downloaded", (info) => publish({status: "downloaded", channel: configuredChannel, version: info.version, handoff: configuredHandoff}));
    autoUpdater.on("error", (error) => publish({status: "error", channel: configuredChannel, message: error.message}));

    return {
        async check(channel = installedChannel) {
            if (!process.env.DASHQL_ENABLE_DEV_UPDATES && !autoUpdater.isUpdaterActive()) {
                return publish({status: "disabled"});
            }
            await configure(channel);
            await autoUpdater.checkForUpdates();
            return status;
        },
        async download(channel) {
            if (available === null || availableChannel !== channel) {
                await configure(channel);
                await autoUpdater.checkForUpdates();
            }
            if (available === null || availableChannel !== channel) throw new Error(`No ${channel} update is available`);
            await autoUpdater.downloadUpdate();
        },
        getStatus: () => status,
        install() {
            if (status.status !== "downloaded") throw new Error("No downloaded update is ready");
            autoUpdater.quitAndInstall(false, true);
        },
    };
}
