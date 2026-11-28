import type { Logger } from '@akohn/dashql/platform/logger/logger';
import type { Runtime } from '@akohn/dashql/runtime';
import { reloadPage } from '../../host/reload_page.js';

const LOG_CTX = 'workbook_relocation';

/// Relocate a single OPFS workbook into a native directory, from the UI (native app only).
///
/// Prompts the user for a target directory, writes the pending edits of the workbook, lets the runtime move it
/// (`relocateWorkbook`: it copies the files into the folder, verifies them, routes the workbook there and deletes the
/// OPFS copy of the files), and reloads the app to re-run the tested storage init + restore path against the new
/// per-workbook layout.
///
/// The OPFS copy is never deleted before the native copy is verified and the workbook tree routes the workbook to it,
/// so any failure leaves the workbook fully intact on OPFS.
///
/// Returns false if the user cancelled the folder picker; true after a successful relocate kicks off
/// the reload (the function does not return in practice on success).
export async function relocateWorkbookToNative(
    workbookId: string,
    runtime: Pick<Runtime, 'storage' | 'relocateWorkbook'>,
    logger: Logger,
): Promise<boolean> {
    // 1. Pick a target directory, the host grants the app the folder
    const folder = await globalThis.dashqlHost?.openDirectory?.('Select a folder for this workbook');
    if (folder == null) {
        // User cancelled.
        return false;
    }

    // 2. Write the pending edits of the workbook. A write that failed or that a hold keeps would be lost with the OPFS
    //    copy, the workbook is not moved then.
    const writer = runtime.storage;
    if (!(await writer.flushWorkbook(workbookId))) {
        throw new Error('The changes of the workbook are not saved yet, it is not moved');
    }
    try {
        // 3. Stop the writer so OPFS isn't mutated mid-copy, then move the workbook.
        writer.pause();
        await runtime.relocateWorkbook(workbookId, folder);
        logger.info('relocated workbook to native storage', { workbookId, target: folder }, LOG_CTX);

        // 4. Reload to re-run the StorageProvider init and the restore of the runtime against the new layout.
        reloadPage();
        return true;
    } catch (e) {
        // Re-arm the writer so the app keeps working on OPFS, then surface the failure via the toast.
        writer.resume();
        logger.error('relocating workbook to native storage failed', {
            workbookId,
            target: folder,
            error: (e as Error)?.message ?? String(e),
        }, LOG_CTX);
        throw e;
    }
}
