import * as React from 'react';
import * as styles from './workbook_file_save_overlay.module.css';

import { DownloadIcon, FileIcon } from '@akohn/dashql-react/components/symbol_icon';

import { AnchorAlignment } from '@akohn/dashql-react/dom/anchored_position';
import { AnchoredOverlay } from '@akohn/dashql-react/components/anchored_overlay';
import { WorkbookExportSettings, WorkbookExportSettingsView, useWorkbookDefaultViewSetting } from './workbook_export_settings_view.js';
import type { WorkbookAction, WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { classNames } from '@akohn/dashql-react/dom/classnames';
import { connectionParamsHaveLoginHint, getConnectionSetupParams } from '@akohn/dashql/platform/connections/connection_params';
import { formatBytes } from '@akohn/dashql-react/format/format';
import { useHost } from '@akohn/dashql-react/host';
import { IconButton } from '@akohn/dashql-react/components/button';
import { DASHQL_ARCHIVE_FILENAME_EXT } from '../../globals.js';
import { useWorkbookResults } from '../../storage/workbook_results_provider.js';
import { useRuntime, useConnectionViews } from '@akohn/dashql-react/hooks';
import type { Runtime } from '@akohn/dashql/runtime';
import type { ExportedResults } from '@akohn/dashql';
import { stringifyError, type LoggerLike } from '@akohn/dashql/platform/logger/logger';
import { useLogger } from '../../host/logger_provider.js';

const LOG_CTX = 'workbook_export';

/// Pack the workbook into an archive with the runtime. The stored results go in only if the settings ask for them, they
/// do by default.
async function packAndCompressFile(
    runtime: Runtime,
    workbookId: string,
    settings: WorkbookExportSettings,
    withResults: boolean,
    logger: LoggerLike | null,
): Promise<Blob> {
    const started = performance.now();
    // The archive stays a Blob that the browser keeps, a large one is paged out of memory. The runtime keeps the stored
    // results pinned until the archive holds them.
    const { archive, results } = await runtime.exportArchive(workbookId, {
        withCatalog: settings.withCatalog,
        withLoginHint: settings.withLoginHint,
        preserveUuids: settings.preserveUUIDs,
        results: withResults,
    });
    const fields = {
        workbookId, bytes: archive.size.toString(), results: results.scriptsWithResult.toString(), resultBytes: results.bytes.toString(),
        scriptsWithResult: results.scriptsWithResult.toString(), totalScripts: results.totalScripts.toString(),
        durationMs: Math.round(performance.now() - started).toString(),
    };
    // The archive without results is packed with every change of the workbook, only a save with results is news
    if (withResults) logger?.info('Packed a workbook file', fields, LOG_CTX);
    else logger?.debug('Packed a workbook file', fields, LOG_CTX);
    return archive;
}

/// The line below the toggle of the query results
function queryResultsHint(counts: ExportedResults | null): string {
    const stored = counts == null ? '' : `${counts.scriptsWithResult} of ${counts.totalScripts} scripts have a stored result. `;
    return `${stored}Results contain query data.`;
}

/// A packed archive and what it was packed of
interface PackedFile {
    file: Blob;
    workbookScripts: WorkbookScripts;
    connections: ReturnType<typeof useConnectionViews>;
    withCatalog: boolean;
    withLoginHint: boolean;
    preserveUUIDs: boolean;
}

interface Props {
    className?: string;
    isOpen: boolean;
    setIsOpen: (v: boolean) => void;
    anchorRef?: React.RefObject<HTMLButtonElement | null>;
    workbookScripts: WorkbookScripts | null;
    fileName?: string;
}

export const WorkbookFileSaveOverlay: React.FC<Props> = (props: Props) => {
    const anchorRef = React.createRef<HTMLDivElement>();
    const buttonRef = React.createRef<HTMLButtonElement>();
    const host = useHost();
    const fileName = `${props.fileName ?? props.workbookScripts?.workbookMetadata.originalFileName ?? "workbook"}.${DASHQL_ARCHIVE_FILENAME_EXT}`;

    const [settings, setSettings] = React.useState<WorkbookExportSettings>({
        withCatalog: true,
        withLoginHint: true,
        preserveUUIDs: false,
        withQueryResults: true,
    });
    const results = useWorkbookResults();
    // The file opens the workbook in its default view, the overlay changes it on the workbook
    const runtime = useRuntime();
    const workbookId = props.workbookScripts?.workbookId;
    const modifyWorkbook = React.useCallback(
        // The setting shows only with a workbook
        (action: WorkbookAction) => runtime.dispatch({ workbook: workbookId! }, action),
        [runtime, workbookId],
    );
    const defaultView = useWorkbookDefaultViewSetting(props.workbookScripts, modifyWorkbook);
    const logger = useLogger() as LoggerLike | null;

    // The scripts with stored results, counted when the overlay opens
    const [resultCounts, setResultCounts] = React.useState<ExportedResults | null>(null);
    React.useEffect(() => {
        const workbookScripts = props.workbookScripts;
        setResultCounts(null);
        if (!props.isOpen || workbookScripts == null || results == null) return;
        let cancelled = false;
        runtime.exportedResults(workbookScripts.workbookId)
            .then(counts => { if (!cancelled) setResultCounts(counts); })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [props.isOpen, props.workbookScripts, results, runtime]);

    // The archive without the results is packed whenever the workbook, its connections or the settings change, it is
    // small. The results can be gigabytes, they are streamed into the archive when it is saved. A pack of settings that
    // changed in the meantime is ignored.
    const { withCatalog, withLoginHint, preserveUUIDs, withQueryResults } = settings;
    const connections = useConnectionViews(props.workbookScripts?.connectionIds);
    const [packed, setPacked] = React.useState<PackedFile | null>(null);
    const [packError, setPackError] = React.useState<string | null>(null);
    React.useEffect(() => {
        if (!props.isOpen) {
            return;
        }
        const workbookScripts = props.workbookScripts;
        if (workbookScripts == null) {
            return;
        }
        let cancelled = false;
        setPackError(null);
        packAndCompressFile(runtime, workbookScripts.workbookId, { withCatalog, withLoginHint, preserveUUIDs }, false, logger)
            .then(file => {
                if (!cancelled) setPacked({ file, workbookScripts, connections, withCatalog, withLoginHint, preserveUUIDs });
            })
            .catch(error => {
                if (cancelled) return;
                logger?.warn('Packing a workbook file failed', { workbookId: workbookScripts.workbookId, error: stringifyError(error) }, LOG_CTX);
                setPackError(`The export failed: ${stringifyError(error)}`);
            });
        return () => { cancelled = true; };
    }, [connections, withCatalog, withLoginHint, preserveUUIDs, props.workbookScripts, props.isOpen, runtime, logger]);
    // The file of the current workbook and settings, derived during render so that the render of a change disables the
    // save at once. The file of the settings before stays until the effect packed the new one, a click would save it.
    const file = packed != null
        && packed.workbookScripts === props.workbookScripts
        && packed.connections === connections
        && packed.withCatalog === withCatalog
        && packed.withLoginHint === withLoginHint
        && packed.preserveUUIDs === preserveUUIDs
        ? packed.file
        : null;

    const hasLoginHint = React.useMemo(
        () => (connections ?? []).some(connection => connectionParamsHaveLoginHint(runtime.core, getConnectionSetupParams(connection))),
        [connections, runtime],
    );

    // A save with the results packs them, closing the overlay drops the archive
    const [saving, setSaving] = React.useState(false);
    const saveRun = React.useRef<{ cancelled: boolean } | null>(null);
    React.useEffect(() => {
        if (props.isOpen || saveRun.current == null) return;
        saveRun.current.cancelled = true;
    }, [props.isOpen]);
    React.useEffect(() => () => {
        if (saveRun.current != null) saveRun.current.cancelled = true;
    }, []);
    const downloadFile = React.useCallback(async () => {
        const workbookScripts = props.workbookScripts;
        if (file == null || workbookScripts == null || saveRun.current != null) return;
        if (!withQueryResults || results == null) {
            await host.downloadFile(file, fileName);
            return;
        }
        const run = { cancelled: false };
        saveRun.current = run;
        setSaving(true);
        setPackError(null);
        try {
            const packed = await packAndCompressFile(runtime, workbookScripts.workbookId, settings, true, logger);
            if (run.cancelled) {
                logger?.info('Dropped a workbook file with query results, the overlay was closed', { workbookId: workbookScripts.workbookId }, LOG_CTX);
                return;
            }
            await host.downloadFile(packed, fileName);
        } catch (error) {
            logger?.warn('Saving a workbook file with query results failed', { workbookId: workbookScripts.workbookId, error: stringifyError(error) }, LOG_CTX);
            if (!run.cancelled) setPackError(`The export failed: ${stringifyError(error)}`);
        } finally {
            saveRun.current = null;
            setSaving(false);
        }
    }, [file, fileName, withQueryResults, results, runtime, settings, props.workbookScripts, logger, host]);
    // The results are stored as they are, the archive grows by about their size
    const fileSize = file == null ? 0 : file.size + (withQueryResults ? resultCounts?.bytes ?? 0 : 0);

    return (
        <AnchoredOverlay
            renderAnchor={props.anchorRef ? null : () => <div ref={anchorRef} />}
            open={props.isOpen}
            onClose={() => props.setIsOpen(false)}
            anchorRef={props.anchorRef ?? anchorRef}
            returnFocusRef={props.anchorRef}
            align={AnchorAlignment.End}
            overlayProps={{
                initialFocusRef: buttonRef,
            }}
        >
            <div className={classNames(styles.overlay, props.className)}>
                <div className={styles.header}>
                    <div className={styles.file_icon_container}>
                        <FileIcon />
                    </div>
                    <div className={styles.file_info}>
                        <div className={styles.file_name}>{fileName}</div>
                        <div className={styles.file_size}>~&nbsp;{formatBytes(fileSize)}</div>
                    </div>
                    <div className={styles.download}>
                        <IconButton
                            ref={buttonRef}
                            onClick={downloadFile}
                            disabled={file == null || file.size === 0 || saving}
                            aria-busy={saving || undefined}
                            aria-labelledby="save-file"
                            aria-label="Save File"
                        >
                            <DownloadIcon />
                        </IconButton>
                    </div>
                </div>
                <WorkbookExportSettingsView
                    withCatalog={true}
                    withLoginHint={hasLoginHint}
                    settings={settings}
                    setSettings={setSettings}
                    queryResults={results != null ? { hint: queryResultsHint(resultCounts) } : undefined}
                    defaultView={defaultView}
                />
                {packError != null && <div className={styles.error} role="alert" data-testid="export-error">{packError}</div>}
            </div>
        </AnchoredOverlay>
    );
};
