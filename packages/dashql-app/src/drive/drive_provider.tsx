import * as React from 'react';

import type { WorkbookDriveLink } from '@akohn/dashql';
import type { WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import { isNativeHost } from '@akohn/dashql-react/dom/app_host';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { OPEN_IMPORTED_WORKBOOK, SELECT_WORKBOOK, useRouterNavigate } from '../app/router.js';
import { shareLinkBase } from '../app/share_link_base.js';
import { useAppConfig } from '../config/app_config.js';
import { DASHQL_ARCHIVE_FILENAME_EXT } from '../globals.js';
import { useLogger } from '../host/logger_provider.js';
import { useWorkbookImport } from '../workbook/persistence/workbook_import_provider.js';
import { driveFileLink, driveLinkOf, type DriveBackend, type DriveFile, type DriveFileRef } from './drive_backend.js';
import { DriveDialog, type DriveDialogState } from './drive_dialog.js';
import { GoogleDriveBackend } from './google/google_drive_backend.js';

const LOG_CTX = 'drive';

interface Drives {
    /// The drives that the deployment configures
    backends: readonly DriveBackend[];
    /// Pick a file in a drive and open it, called in a click
    open(backend: DriveBackend): void;
    /// Open the file of a link, asks for a click before the login
    openLink(file: DriveFileRef): void;
    /// Save a workbook to its file in a drive, or to a new one. Called in a click.
    save(backend: DriveBackend, workbook: WorkbookScripts): void;
}

const NO_DRIVES: Drives = { backends: [], open: () => {}, openLink: () => {}, save: () => {} };
const DRIVES_CTX = React.createContext<Drives>(NO_DRIVES);
/// The drives of the app, none without a provider
export const useDrives = (): Drives => React.useContext(DRIVES_CTX);

/// The dialog as a flow sees it
interface FlowDialog {
    /// Aborted when the user cancels
    signal: AbortSignal;
    /// Show a step that runs
    show(title: string, text: string): void;
    /// Ask a question and wait for the choice, a cancel ends the flow
    ask(state: DriveDialogState): Promise<string>;
    /// Hide the dialog, e.g. while the import asks questions of its own
    hide(): void;
}

/// The flow that runs, there is one at a time
interface RunningFlow {
    abort: AbortController;
    choose: ((id: string) => void) | null;
}

/// Opens and saves workbooks in the drives of the user, with the dialog that this takes. The logins are popups: a flow
/// starts in a click or asks for one, and calls the drive before it awaits anything else.
export function DriveProvider(props: React.PropsWithChildren): React.ReactElement {
    const logger = useLogger();
    const runtime = useRuntime();
    const navigate = useRouterNavigate();
    const { importWorkbook } = useWorkbookImport();
    const google = useAppConfig()?.drives?.google;
    const [dialog, setDialog] = React.useState<DriveDialogState | null>(null);
    const running = React.useRef<RunningFlow | null>(null);

    // The redirect of the login leads to the origin of the web app, the native apps have no drives yet
    const backends = React.useMemo<DriveBackend[]>(() => google != null && !isNativeHost() ? [new GoogleDriveBackend(google)] : [], [google]);

    const run = React.useCallback((title: string, flow: (dialog: FlowDialog) => Promise<void>) => {
        if (running.current != null) return;
        const current: RunningFlow = { abort: new AbortController(), choose: null };
        const { signal } = current.abort;
        running.current = current;
        const ask = (state: DriveDialogState) => new Promise<string>((resolve, reject) => {
            signal.throwIfAborted();
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            current.choose = resolve;
            setDialog(state);
        });
        const show = (title: string, text: string) => {
            current.choose = null;
            setDialog({ title, text, choices: [] });
        };
        void (async () => {
            try {
                await flow({ signal, show, ask, hide: () => setDialog(null) });
            } catch (error) {
                if (signal.aborted) return;
                logger.warn(title, { error: stringifyError(error) }, LOG_CTX);
                await ask({ title, text: stringifyError(error), choices: [], cancelLabel: 'Close' }).catch(() => {});
            } finally {
                running.current = null;
                setDialog(null);
            }
        })();
    }, [logger]);

    /// Import a file, it replaces the workbook that is saved to it. A replacement reloads the app.
    const importFile = React.useCallback(async (dialog: FlowDialog, backend: DriveBackend, file: DriveFile, replace: boolean) => {
        dialog.show(`Opening ${file.name}`, `Reading the file from ${backend.displayName}.`);
        const archive = await backend.readFile(file.id, dialog.signal);
        dialog.hide();
        const workbookId = await importWorkbook({ archive, drive: driveLinkOf(backend, file) }, {
            presentation: { mode: 'centered' },
            conflict: replace ? 'replace' : undefined,
        });
        if (workbookId == null) return;
        logger.info('Opened a workbook of a drive', { workbookId, drive: backend.id }, LOG_CTX);
        navigate({ type: OPEN_IMPORTED_WORKBOOK, value: workbookId });
    }, [importWorkbook, logger, navigate]);

    const openFile = React.useCallback(async (dialog: FlowDialog, backend: DriveBackend, fileId: string) => {
        const { signal } = dialog;
        const { displayName } = backend;
        const title = `Open from ${displayName}`;
        dialog.show(title, 'Looking up the file.');
        let file = await backend.getFile(fileId, signal);
        while (file == null) {
            // The app may see a shared file only after the user picked it once
            const choice = await dialog.ask({
                title,
                text: `DashQL only sees the files that you give it. Select this file in ${displayName} once to open it. If it isn't there, your account has no access to it.`,
                choices: [{ id: 'account', label: 'Use another account' }, { id: 'select', label: 'Select the file', primary: true }],
            });
            dialog.show(title, `Continue in the window of ${displayName}.`);
            if (choice === 'account') await backend.signIn(signal, { chooseAccount: true });
            else fileId = await backend.pickFile(signal, fileId) ?? fileId;
            file = await backend.getFile(fileId, signal);
        }
        const { workbookId, changed } = runtime.driveFile(driveLinkOf(backend, file));
        if (workbookId != null) {
            navigate({ type: SELECT_WORKBOOK, value: workbookId });
            if (!changed) return;
            await dialog.ask({
                title: `${file.name} changed`,
                text: `${displayName} has another version of this workbook. Loading it drops the changes that you made here and did not save.`,
                choices: [{ id: 'load', label: `Load from ${displayName}`, primary: true }],
                cancelLabel: 'Keep my version',
            });
        }
        await importFile(dialog, backend, file, workbookId != null);
    }, [importFile, navigate, runtime]);

    const open = React.useCallback((backend: DriveBackend) => run(`Opening from ${backend.displayName} failed`, async dialog => {
        dialog.show(`Open from ${backend.displayName}`, `Select a .dashql file in the window of ${backend.displayName}.`);
        const fileId = await backend.pickFile(dialog.signal);
        if (fileId != null) await openFile(dialog, backend, fileId);
    }), [openFile, run]);

    const openLink = React.useCallback((ref: DriveFileRef) => {
        const backend = backends.find(backend => backend.id === ref.provider);
        if (backend == null) {
            logger.error('This app can\'t open the drive of the link', { drive: ref.provider }, LOG_CTX);
            return;
        }
        run(`Opening from ${backend.displayName} failed`, async dialog => {
            if (!backend.signedIn) {
                const title = `Open from ${backend.displayName}`;
                await dialog.ask({
                    title,
                    text: `The link opens a workbook in ${backend.displayName}. DashQL only gets access to files that you give it.`,
                    choices: [{ id: 'open', label: `Continue with ${backend.displayName}`, primary: true }],
                });
                dialog.show(title, `Log in in the window of ${backend.displayName}.`);
                await backend.signIn(dialog.signal);
            }
            await openFile(dialog, backend, ref.fileId);
        });
    }, [backends, logger, openFile, run]);

    const save = React.useCallback((backend: DriveBackend, workbook: WorkbookScripts) => {
        const { displayName } = backend;
        const { workbookId } = workbook;
        const link = workbook.workbookMetadata.drive as WorkbookDriveLink | undefined;
        const linkedId = link?.provider === backend.id ? link.fileId : null;
        const title = `Save to ${displayName}`;
        run(`Saving to ${displayName} failed`, async dialog => {
            const { signal } = dialog;
            dialog.show(title, backend.signedIn ? 'Saving the workbook.' : `Log in in the window of ${displayName}.`);
            await backend.signIn(signal);
            dialog.show(title, 'Saving the workbook.');
            // The file that the save replaces, a new one without
            let target: DriveFile | null = null;
            if (linkedId != null) {
                const copy = { id: 'copy', label: 'Save as a new file' };
                target = await backend.getFile(linkedId, signal);
                let choice: string | null = null;
                if (target == null) {
                    choice = await dialog.ask({
                        title,
                        text: `DashQL can't find the file of this workbook in ${displayName}. It may be deleted, or belong to another account.`,
                        choices: [{ id: 'account', label: 'Use another account' }, { ...copy, primary: true }],
                    });
                    if (choice === 'account') {
                        dialog.show(title, `Log in in the window of ${displayName}.`);
                        await backend.signIn(signal, { chooseAccount: true });
                        target = await backend.getFile(linkedId, signal);
                        if (target == null) throw new Error('This account has no access to the file either.');
                    }
                }
                if (target != null && !target.writable) {
                    choice = await dialog.ask({ title, text: `You may only view ${target.name}.`, choices: [{ ...copy, primary: true }] });
                } else if (target != null && runtime.driveFile(driveLinkOf(backend, target)).changed) {
                    choice = await dialog.ask({
                        title: `${target.name} changed`,
                        text: `Somebody saved another version to ${displayName} since you opened the workbook. ${displayName} keeps a version that you overwrite in the history of the file for a while.`,
                        choices: [{ id: 'load', label: 'Load their version' }, { id: 'overwrite', label: 'Overwrite' }, { ...copy, primary: true }],
                    });
                    if (choice === 'load') {
                        await importFile(dialog, backend, target, true);
                        return;
                    }
                }
                if (choice === 'copy') target = null;
                dialog.show(title, 'Saving the workbook.');
            }
            // Everybody who may open the file can read its content, so the results of the queries stay here
            const { archive } = await runtime.exportArchive(workbookId, { withCatalog: true, preserveUuids: true, results: false });
            const saved = target != null
                ? await backend.updateFile(target.id, archive, signal)
                : await backend.createFile(`${workbook.name ?? 'workbook'}.${DASHQL_ARCHIVE_FILENAME_EXT}`, archive, signal);
            runtime.dispatch({ workbook: workbookId }, { kind: 'setDriveLink', value: { link: driveLinkOf(backend, saved) } });
            // A page that closes before the link is stored would take the saved version for one of somebody else
            await runtime.storage.flushWorkbook(workbookId);
            logger.info('Saved a workbook to a drive', { workbookId, drive: backend.id, bytes: archive.size.toString() }, LOG_CTX);
            if (target != null) return;
            const choice = await dialog.ask({
                title: `Saved to ${displayName}`,
                text: `${saved.name} is in ${displayName}. Share it there, then send a link that opens it in DashQL. Query results are not part of the file.`,
                choices: [
                    ...(saved.webUrl != null ? [{ id: 'show', label: `Show in ${displayName}` }] : []),
                    { id: 'copy-link', label: 'Copy link', primary: true },
                ],
                cancelLabel: 'Done',
            });
            if (choice === 'show') window.open(saved.webUrl!, '_blank', 'noopener');
            else await navigator.clipboard.writeText(driveFileLink(shareLinkBase(), { provider: backend.id, fileId: saved.id }));
        });
    }, [importFile, logger, run, runtime]);

    const drives = React.useMemo<Drives>(() => ({ backends, open, openLink, save }), [backends, open, openLink, save]);
    return (
        <DRIVES_CTX.Provider value={drives}>
            {props.children}
            {dialog != null && (
                <DriveDialog
                    state={dialog}
                    onChoose={id => running.current?.choose?.(id)}
                    onCancel={() => running.current?.abort.abort()}
                />
            )}
        </DRIVES_CTX.Provider>
    );
}
