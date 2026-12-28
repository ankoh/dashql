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
    /// Check the feed of the installed channel
    check(): Promise<UpdateStatus>;
    download(channel: UpdateChannel): Promise<void>;
    getStatus(): UpdateStatus;
    install(): void;
}

/// Does a feed offer the handoff to the Tauri app? The file is there once a release of the Tauri app takes over the
/// channel (tools/pack, `--tauri-handoff`).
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

/// The updater of the app. `onInstallFailed` runs once when an install fails, maybe only after `install` returned:
/// Squirrel stages a handoff update when it installs.
export function createElectronUpdater(
    currentVersion: string,
    window: () => BrowserWindow | null,
    onInstallFailed: () => void,
    hasHandoff: (feedUrl: string) => Promise<boolean> = feedHasHandoff,
): ElectronUpdater {
    let status: UpdateStatus = {status: "disabled"};
    // The update of the configured feed
    let available: UpdateInfo | null = null;
    const installedChannel = channelOf(currentVersion);
    let configuredChannel = installedChannel;
    // Does the configured feed hand off to the Tauri app (docs/wip/tauri_migration.md, phase 3)? Its update is the
    // Tauri app, which starts without the storage of this app: the page copies the storage into the handoff folder
    // before it installs, and the app installs it only then, never when it quits.
    let configuredHandoff = false;
    // Is an update downloading or downloaded? Squirrel stages it, so from then on the feed stays as it is: a check would
    // configure another feed and could turn a handoff update into one that installs when the app quits.
    let downloading = false;
    // Does the app quit to install the update?
    let installing = false;

    const publish = (next: UpdateStatus): UpdateStatus => {
        status = next;
        const target = window();
        if (target !== null && !target.isDestroyed()) target.webContents.send("dashql:update-status", next);
        return next;
    };

    // Configure the feed of a channel and check it, unless an update is downloading or downloaded
    const checkFeed = async (channel: UpdateChannel) => {
        if (downloading) return;
        const feedUrl = updateFeedUrlForChannel(channel, process.arch);
        const handoff = await hasHandoff(feedUrl);
        // A download started meanwhile
        if (downloading) return;
        available = null;
        configuredChannel = channel;
        configuredHandoff = handoff;
        // Selects the manifest of the feed, handoff-mac.yml or latest-mac.yml, this is not our release channel. Setting
        // it allows downgrades, hence before allowDowngrade.
        autoUpdater.channel = handoff ? "handoff" : "latest";
        autoUpdater.allowPrerelease = channel === "latest";
        // Never downgrade, also not when switching channels. A newer latest build may have migrated the
        // local storage to a schema an older stable cannot read.
        autoUpdater.allowDowngrade = false;
        autoUpdater.setFeedURL({provider: "generic", url: feedUrl});
        await autoUpdater.checkForUpdates();
    };

    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.channel = "latest";
    autoUpdater.allowDowngrade = false;
    autoUpdater.on("checking-for-update", () => publish({status: "checking", channel: configuredChannel}));
    autoUpdater.on("update-available", (info) => {
        available = info;
        publish({status: "available", channel: configuredChannel, version: info.version, handoff: configuredHandoff});
    });
    autoUpdater.on("update-not-available", (info) => {
        available = null;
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
    const fail = (error: Error) => {
        publish({status: "error", channel: configuredChannel, message: error.message});
        if (!installing) return;
        installing = false;
        onInstallFailed();
    };
    autoUpdater.on("error", fail);

    return {
        async check() {
            if (!process.env.DASHQL_ENABLE_DEV_UPDATES && !autoUpdater.isUpdaterActive()) {
                return publish({status: "disabled"});
            }
            await checkFeed(installedChannel);
            return status;
        },
        async download(channel) {
            if (downloading) throw new Error("An update is downloading or downloaded already");
            if (available === null || configuredChannel !== channel) await checkFeed(channel);
            if (downloading) throw new Error("An update is downloading or downloaded already");
            if (available === null || configuredChannel !== channel) throw new Error(`No ${channel} update is available`);
            downloading = true;
            // MacUpdater reads it when the download ends: Squirrel stages only an update without a handoff, which then
            // installs when the app quits
            autoUpdater.autoInstallOnAppQuit = !configuredHandoff;
            try {
                await autoUpdater.downloadUpdate();
            } catch (error) {
                downloading = false;
                throw error;
            }
        },
        getStatus: () => status,
        install() {
            if (status.status !== "downloaded") throw new Error("No downloaded update is ready");
            installing = true;
            try {
                autoUpdater.quitAndInstall(false, true);
            } catch (error) {
                fail(error as Error);
            }
        },
    };
}
