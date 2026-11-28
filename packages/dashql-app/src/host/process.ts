import type * as core from '@akohn/dashql';
import { Logger, stringifyError } from '@akohn/dashql/platform/logger/logger';
import { getOPFSRoot } from '@akohn/dashql/platform/opfs_root';
import { exportStorageHandoff, type HandoffProgress } from '@akohn/dashql/platform/storage/storage_handoff';

import { DASHQL_VERSION } from '../globals.js';
import { type AppRestart, reloadTab } from './app_hand_over.js';
import { reloadPage } from './reload_page.js';

const LOG_CTX = 'relaunch';

/// What a relaunch needs for the handoff of the storage to the Tauri app
export interface RelaunchContext {
    logger: Logger;
    setupCore: (context: string) => Promise<core.DashQL>;
    restart: AppRestart;
    onHandoffProgress?: HandoffProgress;
}

/// Relaunch the app, the desktop app installs a downloaded update on the way. The update of the Electron app to the
/// Tauri app hands off the storage first (docs/wip/tauri_migration.md, phase 3): the writers stop, the page copies its
/// storage root into the handoff folder of the host, then the host installs. A failed handoff installs nothing, the
/// tab reloads with the storage as it was.
export async function relaunch({ logger, setupCore, restart, onHandoffProgress }: RelaunchContext): Promise<void> {
    logger.info("Relaunching", {}, LOG_CTX);
    const host = globalThis.dashqlHost;
    if (host?.updates === undefined) {
        reloadPage();
        return;
    }
    const status = await host.updates.getStatus();
    const handoff = host.handoffExport;
    if (status.status !== 'downloaded' || status.handoff !== true) {
        await host.updates.install();
        return;
    }
    if (handoff === undefined) throw new Error('The host can not hand off the storage');
    const dashql = await setupCore(LOG_CTX);
    await restart(async () => {
        try {
            const files = await exportStorageHandoff(dashql, await getOPFSRoot(), handoff, DASHQL_VERSION, { onProgress: onHandoffProgress });
            logger.info("Handed off the storage", { files: files.toString() }, LOG_CTX);
            await host.updates!.install();
        } catch (error) {
            logger.error("Failed to hand off the storage", { error: stringifyError(error) }, LOG_CTX);
            await reloadTab();
        }
    });
}
