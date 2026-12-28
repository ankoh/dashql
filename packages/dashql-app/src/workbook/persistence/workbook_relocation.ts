import type { Logger } from '@akohn/dashql/platform/logger/logger';
import type { Runtime } from '@akohn/dashql/runtime';
import { reloadPage } from '../../host/reload_page.js';

const LOG_CTX = 'workbook_relocation';

/// Relocate a single OPFS workbook into a native directory, from the UI (native app only).
///
/// Prompts the user for a target directory, lets the runtime move the workbook (`relocateWorkbook`: it writes the
/// pending edits, copies the files into the folder, verifies them, routes the workbook there and deletes the OPFS copy of
/// the files), and reloads the app to re-run the tested storage init + restore path against the new per-workbook layout.
///
/// The OPFS copy is never deleted before the native copy is verified and the workbook tree routes the workbook to it,
/// so any failure leaves the workbook fully intact on OPFS and the app keeps writing there.
///
/// Returns false if the user cancelled the folder picker; true after a successful relocate kicks off
/// the reload (the function does not return in practice on success).
export async function relocateWorkbookToNative(
    workbookId: string,
    runtime: Pick<Runtime, 'relocateWorkbook'>,
    logger: Logger,
): Promise<boolean> {
    // The host grants the app the folder that the user picks
    const folder = await globalThis.dashqlHost?.openDirectory?.('Select a folder for this workbook');
    if (folder == null) {
        // User cancelled.
        return false;
    }
    try {
        await runtime.relocateWorkbook(workbookId, folder);
    } catch (e) {
        // Surface the failure via the toast
        logger.error('relocating workbook to native storage failed', {
            workbookId,
            target: folder,
            error: (e as Error)?.message ?? String(e),
        }, LOG_CTX);
        throw e;
    }
    logger.info('relocated workbook to native storage', { workbookId, target: folder }, LOG_CTX);
    // Reload to re-run the StorageProvider init and the restore of the runtime against the new layout
    reloadPage();
    return true;
}
