import {beforeEach, describe, expect, it, vi} from "vitest";

import {createElectronUpdater} from "./updater.js";

// The autoUpdater of electron-updater as the updater drives it. Like MacUpdater it reads autoInstallOnAppQuit when a
// download ends: true lets Squirrel stage the update, which a quit then installs.
const autoUpdater = vi.hoisted(() => {
    const listeners = new Map<string, ((arg: unknown) => void)[]>();
    const emit = (event: string, arg?: unknown) => listeners.get(event)?.forEach((listener) => listener(arg));
    const fake = {
        listeners,
        autoDownload: true,
        autoInstallOnAppQuit: true,
        channel: null as string | null,
        allowPrerelease: false,
        allowDowngrade: false,
        // The feeds that were configured, in order
        feeds: [] as string[],
        // The version that the next check finds, null finds none
        offer: null as string | null,
        // The download in flight
        finishDownload: null as (() => void) | null,
        failDownload: null as (() => void) | null,
        // autoInstallOnAppQuit when the last download ended
        installOnQuit: null as boolean | null,
        on(event: string, listener: (arg: unknown) => void) {
            listeners.set(event, [...(listeners.get(event) ?? []), listener]);
            return fake;
        },
        isUpdaterActive: () => true,
        setFeedURL(options: {url: string}) {
            fake.feeds.push(options.url);
        },
        async checkForUpdates() {
            emit("checking-for-update");
            if (fake.offer === null) emit("update-not-available", {version: "1.0.0"});
            else emit("update-available", {version: fake.offer});
        },
        downloadUpdate() {
            emit("download-progress", {transferred: 1, total: 2});
            return new Promise<string[]>((resolve, reject) => {
                fake.finishDownload = () => {
                    fake.installOnQuit = fake.autoInstallOnAppQuit;
                    emit("update-downloaded", {version: fake.offer});
                    resolve([]);
                };
                fake.failDownload = () => {
                    const error = new Error("The download failed");
                    emit("error", error);
                    reject(error);
                };
            });
        },
        quitAndInstall: vi.fn(() => {}),
        // Squirrel fails to stage or to install the update
        failInstall: () => emit("error", new Error("The install failed")),
    };
    return fake;
});

vi.mock("electron-updater", () => ({default: {autoUpdater}}));
vi.mock("electron", () => ({net: {}}));

const STABLE_FEED = `https://get.dashql.app/channels/stable/macos/${process.arch}`;

/// An updater of version 1.0.0 whose feeds hand off to the Tauri app while `handoff.value` is true
function updater(handoff: {value: boolean}, onInstallFailed: () => void = () => {}) {
    return createElectronUpdater("1.0.0", () => null, onInstallFailed, async () => handoff.value);
}

describe("createElectronUpdater", () => {
    beforeEach(() => {
        autoUpdater.listeners.clear();
        autoUpdater.feeds = [];
        autoUpdater.offer = "1.1.0";
        autoUpdater.finishDownload = null;
        autoUpdater.failDownload = null;
        autoUpdater.installOnQuit = null;
    });

    it("installs an update without a handoff when the app quits", async () => {
        const electron = updater({value: false});
        expect(await electron.check()).toMatchObject({status: "available", channel: "stable", version: "1.1.0", handoff: false});
        expect(autoUpdater.channel).toBe("latest");
        const download = electron.download("stable");
        autoUpdater.finishDownload!();
        await download;
        expect(autoUpdater.installOnQuit).toBe(true);
        expect(electron.getStatus()).toEqual({status: "downloaded", channel: "stable", version: "1.1.0", handoff: false});
    });

    it("keeps a handoff update a handoff update while it downloads and once it is downloaded", async () => {
        const handoff = {value: true};
        const electron = updater(handoff);
        expect(await electron.check()).toMatchObject({status: "available", handoff: true});
        expect(autoUpdater.channel).toBe("handoff");
        const download = electron.download("stable");
        // The HEAD of handoff-mac.yml fails now, e.g. a check of a refresh of the page
        handoff.value = false;
        expect(await electron.check()).toMatchObject({status: "downloading", channel: "stable", handoff: true});
        await expect(electron.download("latest")).rejects.toThrow("An update is downloading or downloaded already");
        autoUpdater.finishDownload!();
        await download;
        expect(await electron.check()).toEqual({status: "downloaded", channel: "stable", version: "1.1.0", handoff: true});
        await expect(electron.download("stable")).rejects.toThrow("An update is downloading or downloaded already");
        expect(autoUpdater.feeds).toEqual([STABLE_FEED]);
        expect(autoUpdater.channel).toBe("handoff");
        // Squirrel never staged the Tauri app, a quit installs nothing
        expect(autoUpdater.installOnQuit).toBe(false);
    });

    it("leaves the feed of a download that started while a check waited for the handoff manifest", async () => {
        // The first HEAD answers at once, the second when the test says so
        let answerHead: (handoff: boolean) => void = () => {};
        let heads = 0;
        const electron = createElectronUpdater("1.0.0", () => null, () => {}, () => heads++ === 0
            ? Promise.resolve(true)
            : new Promise<boolean>((resolve) => { answerHead = resolve; }));
        await electron.check();
        const check = electron.check();
        const download = electron.download("stable");
        answerHead(false);
        expect(await check).toMatchObject({status: "downloading", handoff: true});
        autoUpdater.finishDownload!();
        await download;
        expect(autoUpdater.feeds).toEqual([STABLE_FEED]);
        expect(autoUpdater.installOnQuit).toBe(false);
        expect(electron.getStatus()).toMatchObject({status: "downloaded", handoff: true});
    });

    it("checks again after a failed download", async () => {
        const handoff = {value: true};
        const electron = updater(handoff);
        await electron.check();
        const download = electron.download("stable");
        autoUpdater.failDownload!();
        await expect(download).rejects.toThrow("The download failed");
        handoff.value = false;
        expect(await electron.check()).toMatchObject({status: "available", handoff: false});
        const retry = electron.download("stable");
        autoUpdater.finishDownload!();
        await retry;
        expect(autoUpdater.installOnQuit).toBe(true);
        expect(electron.getStatus()).toMatchObject({status: "downloaded", handoff: false});
    });

    it("tells once that an install failed, not that a download did", async () => {
        const onInstallFailed = vi.fn();
        const electron = updater({value: true}, onInstallFailed);
        await electron.check();
        const failed = electron.download("stable");
        autoUpdater.failDownload!();
        await expect(failed).rejects.toThrow("The download failed");
        await electron.check();
        const download = electron.download("stable");
        autoUpdater.finishDownload!();
        await download;

        // Squirrel stages a handoff update only once it installs, `install` returned by then
        electron.install();
        expect(onInstallFailed).not.toHaveBeenCalled();
        autoUpdater.failInstall();
        autoUpdater.failInstall();
        expect(onInstallFailed).toHaveBeenCalledTimes(1);
    });

    it("tells that an install failed at once", async () => {
        const onInstallFailed = vi.fn();
        const electron = updater({value: false}, onInstallFailed);
        await electron.check();
        const download = electron.download("stable");
        autoUpdater.finishDownload!();
        await download;
        autoUpdater.quitAndInstall.mockImplementationOnce(() => { throw new Error("no update"); });
        electron.install();
        expect(onInstallFailed).toHaveBeenCalledTimes(1);
    });
});
