import { Logger } from '@akohn/dashql/platform/logger/logger';

/// Relaunch the app, the desktop app installs a downloaded update on the way
export async function relaunch(logger: Logger): Promise<void> {
    logger.info("Relaunching", {});
    if (globalThis.dashqlHost?.updates !== undefined) {
        await globalThis.dashqlHost.updates.install();
        return;
    }
    window.location.reload();
}
