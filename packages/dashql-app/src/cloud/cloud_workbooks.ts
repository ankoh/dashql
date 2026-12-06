import * as React from 'react';

import { useOptionalRuntime, useWorkbooks } from '@akohn/dashql-react/hooks';
import type { WorkbookCloudLink } from '@akohn/dashql/platform/storage/storage_backend';
import { useStorageReader } from '../storage/storage_provider.js';
import type * as core from '@akohn/dashql';
import { useDeleteConnection } from '../connections/connection_deletion.js';
import { IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';
import {
    cloudLoadingDetail,
    cloudLoadingDownloaded,
    cloudLoadingFailed,
    cloudLoadingStep,
    setCloudWorkbookLoading,
    startCloudLoading,
    updateCloudWorkbookLoading,
    type CloudLoadingCounts,
} from './cloud_workbook_loading.js';
import {
    importedWorkbook,
    useWorkbookImport,
    type WorkbookImportConnectionMapping,
    type WorkbookImportProgressConsumer,
} from '../workbook/persistence/workbook_import_provider.js';
import { useLogger } from '../host/logger_provider.js';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import { SELECT_IMPORTED_WORKBOOK, SELECT_WORKBOOK, useRouteContext, useRouterNavigate } from '../app/router.js';
import { useEmbeddedDatabaseSetup } from '../host/embedded_database_provider.js';
import {
    isCloudPreview,
    workbookCloudLink,
    type WorkbookAction,
    type WorkbookScripts,
} from '@akohn/dashql/platform/workbook/workbook_scripts';
import { useDeleteWorkbook } from '../workbook/workbook_lifecycle.js';
import { useClouds, type CloudState } from './cloud_state.js';
import { useCloudQueries } from './cloud_query.js';
import { clearCloudPublish, cloudPublishStatus, trackCloudPublish, type CloudPublishTracker } from './cloud_publish_status.js';
import { CloudPublishTooLargeError, deleteCloudWorkbook, listCloudWorkbookVersions, publishCloudWorkbook, readCloudWorkbook, type CloudWorkbookTables, type CloudWorkbookVersion } from './cloud_store.js';
import type { CloudQuery } from './cloud_store_schema.js';
import { useWorkbookResults } from '../storage/workbook_results_provider.js';
import {
    createCloudFolder,
    deleteCloudFolder,
    listCloudEntries,
    moveCloudFolder,
    moveCloudWorkbook,
    readCloudFolderPath,
    renameCloudFolder,
    type CloudFolder,
    type CloudListRequest,
    type CloudPage,
} from './cloud_folders.js';

// The published workbooks of the cloud in the app: opening a version read-only, importing it, publishing a local
// workbook. See docs/design/cloud.md.
//
// A version opens like an imported file, as a workbook of its own that is linked to the published workbook and its
// cloud. A preview is marked in the link: the sidebar lists it with its cloud and not with the local workbooks, and its
// scripts can't be changed. Importing a preview drops the mark, the workbook stays where it is. A preview that is left
// is discarded. The app may have several clouds, every call names the cloud it goes to.

const LOG_CTX = 'cloud_workbooks';

/// The store of a cloud as a link names it, nothing for a store without an id
function storeOf(cloud: CloudState): { storeId?: string } {
    const storeId = cloud.installation?.storeId;
    return storeId == null ? {} : { storeId };
}

/// Find the local workbook that shows a version of a published workbook, a preview or an imported one
export function findLinkedWorkbook(
    workbooks: Iterable<WorkbookScripts>,
    cloudWorkbookId: string,
    options: { versionId?: string; preview?: boolean } = {},
): WorkbookScripts | null {
    for (const workbook of workbooks) {
        const link = workbookCloudLink(workbook);
        if (link == null || link.workbookId !== cloudWorkbookId) continue;
        if (options.versionId != null && link.versionId !== options.versionId) continue;
        if (options.preview != null && isCloudPreview(workbook) !== options.preview) continue;
        return workbook;
    }
    return null;
}

/// The previews by the id of the local preview: the version it shows, its tables and whether a connection uses an
/// existing one that the import would ask about. A preview that outlived the page is imported again from the cloud.
interface PreviewSource {
    link: WorkbookCloudLink;
    tables: CloudWorkbookTables;
    unasked: boolean;
}
const previewSources = new Map<string, PreviewSource>();
/// The previews being discarded, the cleanup and an import may both discard one
const discarding = new Set<string>();

/// The connections that a preview registered: those it uses that no other workbook uses and that the app manifest
/// doesn't keep. A preview links only to connections of the manifest and registers the others, its files keep them, so
/// this holds after a reload as well.
export function previewConnections(workbookId: string, used: readonly string[], kept: ReadonlySet<string>, workbooksOf: (connectionId: string) => readonly string[]): string[] {
    return used.filter(connectionId => !kept.has(connectionId) && workbooksOf(connectionId).every(other => other === workbookId));
}

/// Follows the loading of a version
interface CloudLoadingProgress {
    downloaded: (counts: CloudLoadingCounts) => void;
    mapped: (mapping: WorkbookImportConnectionMapping) => void;
    imported: WorkbookImportProgressConsumer;
}

/// Shows the loading of a version on the card in place of the feed
function cloudLoadingProgress(): CloudLoadingProgress {
    return {
        downloaded: counts => updateCloudWorkbookLoading(state => cloudLoadingDownloaded(state, counts)),
        mapped: mapping => updateCloudWorkbookLoading(state => {
            const total = state.steps.find(step => step.id === 'connections')?.detail ?? '';
            return mapping.registered.length === 0 ? state : cloudLoadingDetail(state, 'connections', `${total}, ${mapping.registered.length} new`);
        }),
        imported: progress => updateCloudWorkbookLoading(state => {
            switch (progress.step) {
                case 'workbook':
                    return state;
                case 'results': {
                    if (progress.outcome == null) return cloudLoadingStep(state, 'results');
                    const { added, total } = progress.outcome;
                    return cloudLoadingDetail(state, 'results', `${added} of ${total}`,
                        added < total ? IndicatorStatus.Failed : IndicatorStatus.Succeeded);
                }
                default:
                    return cloudLoadingStep(state, progress.step);
            }
        }),
    };
}

/// The metadata of a workbook read from the cloud, linked to the version it was read from. Whatever the workbook was
/// linked to when it was published stays behind, and so does the mark of the greeter.
export function linkedWorkbookMetadata<M extends { cloud?: WorkbookCloudLink; ephemeral?: boolean }>(metadata: M, link: WorkbookCloudLink): M {
    const { cloud: _published, ephemeral: _ephemeral, ...rest } = metadata;
    return { ...rest, cloud: link } as M;
}

/// Where a workbook is published
export interface CloudPublishRequest {
    cloudId: string;
    /// Publish a new published workbook, also when the workbook is linked to one of the cloud
    asNew: boolean;
    /// The folder of a new published workbook, the top without one
    folderId?: string | null;
}

export interface CloudWorkbooks {
    /// Can the published workbooks of a cloud be read and written? Its connection is online and DashQL is installed.
    isReady: (cloudId: string) => boolean;
    /// Open a version of a published workbook, the latest without one: read-only as a preview, or imported. Resolves
    /// the id of the local workbook, null if the import was cancelled.
    open: (cloudId: string, cloudWorkbookId: string, options: { versionId?: string; preview: boolean; name?: string }) => Promise<string | null>;
    /// Import a preview, it becomes a local workbook that stays linked to the published workbook
    importPreview: (workbookId: string) => Promise<string | null>;
    /// Discard a preview
    discardPreview: (workbookId: string) => Promise<void>;
    /// Publish a local workbook to a cloud: a new version of the published workbook it is linked to if that is in the
    /// cloud, otherwise a new published workbook
    publish: (workbookId: string, options: CloudPublishRequest) => Promise<CloudWorkbookVersion>;
    /// Delete a published workbook, a cleanup removes it after 30 days
    remove: (cloudId: string, cloudWorkbookId: string) => Promise<void>;
    /// A page of the folders and workbooks of a folder, or of the workbooks that a search finds
    list: (cloudId: string, request: CloudListRequest, signal?: AbortSignal) => Promise<CloudPage>;
    /// The folders from the top down to a folder, the folder last
    folderPath: (cloudId: string, folderId: string, signal?: AbortSignal) => Promise<CloudFolder[]>;
    /// The versions of a published workbook, the latest first
    listVersions: (cloudId: string, cloudWorkbookId: string, signal?: AbortSignal) => Promise<CloudWorkbookVersion[]>;
    /// Create a folder of published workbooks in a folder, at the top without one
    createFolder: (cloudId: string, name: string, parentId: string | null) => Promise<CloudFolder>;
    /// Rename a folder
    renameFolder: (cloudId: string, folderId: string, name: string) => Promise<void>;
    /// Delete a folder, its folders and workbooks move to its parent
    deleteFolder: (cloudId: string, folderId: string) => Promise<void>;
    /// Move a published workbook into a folder, to the top without one
    move: (cloudId: string, cloudWorkbookId: string, folderId: string | null) => Promise<void>;
    /// Move a folder into another one, to the top without one
    moveFolder: (cloudId: string, folderId: string, parentId: string | null) => Promise<void>;
}

/// A cloud that can be read and written, with its statements
interface ReadyCloud {
    cloud: CloudState;
    query: CloudQuery;
    database: string;
}

export function useCloudWorkbooks(): CloudWorkbooks {
    const { clouds } = useClouds();
    const queryOf = useCloudQueries();
    // The clouds by id, read by the calls when they run
    const cloudsRef = React.useRef(clouds);
    cloudsRef.current = clouds;
    const isReady = React.useCallback((cloudId: string) => {
        const cloud = clouds.find(candidate => candidate.connectionId === cloudId);
        return cloud != null && cloud.online && cloud.readable;
    }, [clouds]);
    /// The cloud of a call, it has to be online
    const readyCloud = React.useCallback((cloudId: string): ReadyCloud => {
        const cloud = cloudsRef.current.find(candidate => candidate.connectionId === cloudId);
        if (cloud == null) throw new Error('The connection is no cloud');
        if (!cloud.online) throw new Error(cloud.connection.name == null ? 'The cloud is not online' : `The cloud ${cloud.connection.name} is not online`);
        return { cloud, query: queryOf(cloudId), database: cloud.database };
    }, [queryOf]);
    const archiveDatabase = useEmbeddedDatabaseSetup();
    const workbookImport = useWorkbookImport();
    const navigate = useRouterNavigate();
    // The workbook that the route shows as imported, read by the calls when they run
    const route = useRouteContext();
    const importedRef = React.useRef(route.importedWorkbookId);
    importedRef.current = route.importedWorkbookId;
    // The workbook that the route shows, read by a publish when it ends
    const shownRef = React.useRef(route.workbookId);
    shownRef.current = route.workbookId;
    const runtime = useOptionalRuntime();
    /// A workbook of the last flush
    const readWorkbook = React.useCallback((workbookId: string) => runtime?.store.get('workbook', workbookId) ?? null, [runtime]);
    /// The workbooks of the last flush
    const readWorkbooks = React.useCallback(() => [...runtime?.store.all('workbook').values() ?? []], [runtime]);
    const dispatchScripts = React.useCallback((workbookId: string, action: WorkbookAction) => {
        if (runtime == null) throw new Error('the workbooks need a RuntimeProvider');
        return runtime.dispatch({ workbook: workbookId }, action);
    }, [runtime]);
    const deleteScripts = useDeleteWorkbook();
    const storageReader = useStorageReader();
    const storageWriter = runtime?.storage ?? null;
    const logger = useLogger();
    const deleteConnection = useDeleteConnection();
    const workbookResults = useWorkbookResults();

    const discardPreview = React.useCallback(async (workbookId: string) => {
        const scripts = readWorkbook(workbookId);
        if (runtime == null || storageWriter == null || scripts == null || !isCloudPreview(scripts) || discarding.has(workbookId)) return;
        discarding.add(workbookId);
        try {
            // The computations of the queries of the preview go with it, the connections stay
            const connections = scripts.connectionIds;
            try {
                await deleteScripts(workbookId);
            } catch (error) {
                logger.warn('Discarding a cloud preview failed', { workbookId, error: stringifyError(error) }, LOG_CTX);
                return;
            }
            // The connections that the preview registered go with it
            const manifest = storageReader.workbookFolders == null ? null : await storageReader.workbookFolders.loadManifest();
            const kept = new Set<string>((manifest?.connections ?? []).map(entry => entry.id));
            const workbooksOf = (connectionId: string) => runtime.store.get('connection', connectionId)?.workbooks ?? [];
            for (const connectionId of previewConnections(workbookId, connections, kept, workbooksOf)) {
                await deleteConnection(connectionId);
            }
            previewSources.delete(workbookId);
            logger.info('Discarded a cloud preview', { workbookId }, LOG_CTX);
        } finally {
            discarding.delete(workbookId);
        }
    }, [deleteConnection, deleteScripts, logger, readWorkbook, runtime, storageReader, storageWriter]);

    /// Read the tables of a version into an import of the runtime, nothing is written
    const readTables = React.useCallback((tables: CloudWorkbookTables) =>
        workbookImport.readImport({ tables: { ...tables, errorPrefix: 'Invalid cloud workbook' } }), [workbookImport]);

    /// Read a version of a published workbook, the latest without one, into an import of the runtime
    const readVersion = React.useCallback(async (cloudId: string, cloudWorkbookId: string, versionId?: string) => {
        if (runtime == null) throw new Error('the workbooks need a RuntimeProvider');
        const { query, database } = readyCloud(cloudId);
        if (archiveDatabase == null) throw new Error('Reading a published workbook needs the embedded database');
        const local = await archiveDatabase('cloud_read');
        const { version, tables } = await readCloudWorkbook(runtime.core, query, local, cloudWorkbookId, { database, versionId });
        return { version, tables, preview: await readTables(tables) };
    }, [archiveDatabase, readTables, readyCloud, runtime]);

    /// Import a version that was read as a local workbook of its own, linked to the version, with its query results.
    /// The import maps its connections to the connections of the app, a preview asks nothing. An import that is
    /// cancelled or fails is dropped.
    const importVersion = React.useCallback(async (
        preview: core.ImportPreview,
        link: WorkbookCloudLink,
        onConnections?: (mapping: WorkbookImportConnectionMapping) => void,
        onProgress?: WorkbookImportProgressConsumer,
    ): Promise<string | null> => {
        try {
            const prepared = await workbookImport.prepareImport(preview, { connections: link.preview ? 'preview' : 'ask', onProgress });
            if (prepared == null) return null;
            // Every version opens as a workbook of its own, an id of a local workbook never clashes with it
            return await workbookImport.commitImport(prepared, null, {
                workbookId: crypto.randomUUID(),
                metadata: linkedWorkbookMetadata(importedWorkbook(preview).metadata, link),
                onConnections,
                onProgress,
            });
        } catch (error) {
            workbookImport.dropImport(preview);
            throw error;
        }
    }, [workbookImport]);

    /// Download a version and import it, as a preview or as a local workbook
    const openVersion = React.useCallback(async (
        cloudId: string,
        cloudWorkbookId: string,
        options: { versionId?: string; preview: boolean },
        progress: CloudLoadingProgress,
    ) => {
        const { cloud } = readyCloud(cloudId);
        const workbooks = readWorkbooks();
        // A preview of the version is shown again
        const shown = options.preview && options.versionId != null
            ? findLinkedWorkbook(workbooks, cloudWorkbookId, { versionId: options.versionId, preview: true })
            : null;
        // A version opens like a dropped file or a shared link, its dashboard or dataflow without the workbench
        if (shown != null) {
            navigate({ type: SELECT_IMPORTED_WORKBOOK, value: shown.workbookId });
            return shown.workbookId;
        }
        const { version, tables, preview } = await readVersion(cloudId, cloudWorkbookId, options.versionId);
        progress.downloaded({
            version: version.version,
            connections: importedWorkbook(preview).connections.length,
            results: preview.results.count,
            scripts: preview.scriptCount,
            attachments: preview.attachmentCount,
        });
        if (options.preview) {
            const again = findLinkedWorkbook(readWorkbooks(), cloudWorkbookId, { versionId: version.versionId, preview: true });
            if (again != null) {
                workbookImport.dropImport(preview);
                navigate({ type: SELECT_IMPORTED_WORKBOOK, value: again.workbookId });
                return again.workbookId;
            }
        }
        // The link names the store, the path of a preview follows from it while the cloud is offline
        const link: WorkbookCloudLink = { workbookId: cloudWorkbookId, versionId: version.versionId, connectionId: cloudId, ...storeOf(cloud) };
        let imported: string | null;
        if (options.preview) {
            // A preview keeps the connections of the version, the ones the app doesn't have are registered for it
            let mapping: WorkbookImportConnectionMapping = { registered: [], unasked: false };
            imported = await importVersion(preview, { ...link, preview: true }, decided => { mapping = decided; progress.mapped(decided); }, progress.imported);
            if (imported != null) previewSources.set(imported, { link, tables, unasked: mapping.unasked });
        } else {
            imported = await importVersion(preview, link, progress.mapped, progress.imported);
        }
        if (imported == null) return null;
        logger.info('Opened a published workbook', {
            workbookId: imported, cloudWorkbookId, versionId: version.versionId, preview: String(options.preview),
        }, LOG_CTX);
        navigate({ type: SELECT_IMPORTED_WORKBOOK, value: imported });
        // One preview at a time, the others were left
        if (options.preview) {
            for (const other of readWorkbooks()) {
                if (other.workbookId !== imported && isCloudPreview(other)) await discardPreview(other.workbookId);
            }
        }
        return imported;
    }, [discardPreview, importVersion, logger, navigate, readWorkbooks, readVersion, readyCloud, workbookImport]);

    const open = React.useCallback(async (cloudId: string, cloudWorkbookId: string, options: { versionId?: string; preview: boolean; name?: string }) => {
        setCloudWorkbookLoading(startCloudLoading(options.name ?? 'Untitled', options.preview));
        try {
            const opened = await openVersion(cloudId, cloudWorkbookId, options, cloudLoadingProgress());
            setCloudWorkbookLoading(null);
            return opened;
        } catch (error) {
            // The card stays with the step that failed until it is closed
            updateCloudWorkbookLoading(state => cloudLoadingFailed(state, error instanceof Error ? error.message : String(error)));
            throw error;
        }
    }, [openVersion]);

    /// Import a preview as a local workbook. A preview whose connections map without a question becomes the local
    /// workbook, it only loses its mark. Otherwise the version is imported again, now asking about the connections, and
    /// the preview is discarded.
    const importPreview = React.useCallback(async (workbookId: string) => {
        // A preview that still shows as imported stays so as the local workbook
        const shownAsImported = importedRef.current === workbookId;
        const scripts = readWorkbook(workbookId);
        const link = scripts == null ? null : workbookCloudLink(scripts);
        if (link == null || !link.preview) return null;
        const cloudId = link.connectionId;
        const versionLink: WorkbookCloudLink = {
            workbookId: link.workbookId, versionId: link.versionId, connectionId: cloudId, ...(link.storeId == null ? {} : { storeId: link.storeId }),
        };
        const source = previewSources.get(workbookId);
        if (source != null && !source.unasked) {
            dispatchScripts(workbookId, { kind: 'setCloudLink', value: { link: versionLink } });
            previewSources.delete(workbookId);
            logger.info('Imported a cloud preview', { workbookId, cloudWorkbookId: link.workbookId, versionId: link.versionId }, LOG_CTX);
            return workbookId;
        }
        const preview = source != null ? await readTables(source.tables) : (await readVersion(cloudId, link.workbookId, link.versionId)).preview;
        const imported = await importVersion(preview, versionLink);
        if (imported == null) return null;
        logger.info('Imported a cloud preview again', { workbookId: imported, preview: workbookId, cloudWorkbookId: link.workbookId, versionId: link.versionId }, LOG_CTX);
        navigate({ type: shownAsImported ? SELECT_IMPORTED_WORKBOOK : SELECT_WORKBOOK, value: imported });
        await discardPreview(workbookId);
        return imported;
    }, [discardPreview, dispatchScripts, importVersion, logger, navigate, readTables, readWorkbook, readVersion]);

    const publishVersion = React.useCallback(async (workbookId: string, options: CloudPublishRequest, tracker: CloudPublishTracker) => {
        const { cloud, query, database } = readyCloud(options.cloudId);
        const scripts = readWorkbook(workbookId);
        if (scripts == null) throw new Error(`Unknown workbook ${workbookId}`);
        if (isCloudPreview(scripts)) throw new Error('A preview of a published workbook is imported before it is published');
        const link = workbookCloudLink(scripts);
        // A new version goes to the published workbook of the link only in its own cloud
        const linkedHere = link?.connectionId === options.cloudId;
        if (runtime == null) throw new Error('Publishing a workbook needs the runtime');
        if (archiveDatabase == null) throw new Error('Publishing a workbook needs the embedded database');
        const local = await archiveDatabase('cloud_publish');
        const cloudWorkbookId = options.asNew || !linkedHere ? undefined : link?.workbookId;
        const folderId = options.folderId ?? undefined;
        // The runtime reads the workbook from the storage with the changes that are pending. The stored results go
        // along, a preview shows them for the connections that it doesn't run on, they stay pinned until the publish
        // sent them. Whoever opens the workbook logs in to the connections with their own account.
        const written: { version: CloudWorkbookVersion | null; results: number } = { version: null, results: 0 };
        const publishTables = (results: boolean) => {
            return runtime.exportTables(workbookId, { withCatalog: true, withLoginHint: false, results }, async tables => {
                written.results = tables.workbook_results.length;
                written.version = await publishCloudWorkbook(runtime.core, query, local, tables, {
                    database, workbookId: cloudWorkbookId, folderId, onProgress: tracker.report, signal: tracker.signal,
                });
            });
        };
        const published = await publishTables(workbookResults != null).catch(async error => {
            // Only the query results are left out, a workbook that is too large without them fails
            if (!(error instanceof CloudPublishTooLargeError) || written.results === 0) throw error;
            logger.warn('The query results are too large to publish, publishing without them', { workbookId, error: stringifyError(error) }, LOG_CTX);
            tracker.withoutResults();
            return await publishTables(false);
        });
        const publishedVersion = written.version;
        if (publishedVersion == null) throw new Error(`The publish of workbook ${workbookId} wrote no version`);
        dispatchScripts(workbookId, {
            kind: 'setCloudLink',
            value: { link: { workbookId: publishedVersion.workbookId, versionId: publishedVersion.versionId, connectionId: options.cloudId, ...storeOf(cloud) } },
        });
        logger.info('Published a workbook', {
            workbookId, cloudId: options.cloudId, cloudWorkbookId: publishedVersion.workbookId, versionId: publishedVersion.versionId,
            version: String(publishedVersion.version), results: String(published.files),
        }, LOG_CTX);
        tracker.report({ type: 'step', id: 'refresh' });
        await cloud.refresh();
        return publishedVersion;
    }, [archiveDatabase, dispatchScripts, logger, workbookResults, readWorkbook, readyCloud, runtime]);
    // The screen of the workbook shows the publish. Once published, the version opens read-only, where Share as URL
    // gives the link to the published workbook, unless another workbook is shown or the publish went on in the background.
    const publish = React.useCallback((workbookId: string, options: CloudPublishRequest) => {
        if (shownRef.current !== workbookId) navigate({ type: SELECT_WORKBOOK, value: workbookId });
        const name = readWorkbook(workbookId)?.name ?? undefined;
        const run = trackCloudPublish(workbookId, options, tracker => publishVersion(workbookId, options, tracker));
        run.then(version => {
            if (shownRef.current !== workbookId || cloudPublishStatus(workbookId)?.hidden !== false) return;
            // The steps of the publish ended, the card of the version takes over
            clearCloudPublish(workbookId);
            open(options.cloudId, version.workbookId, { versionId: version.versionId, preview: true, name }).catch(error => {
                logger.error('Opening the published workbook failed', { workbookId, cloudId: options.cloudId, error: stringifyError(error) }, LOG_CTX);
            });
        }, () => {});
        return run;
    }, [logger, navigate, open, publishVersion, readWorkbook]);

    /// Run a change of a cloud and look at the cloud again, its listings read again
    const change = React.useCallback(async <T>(cloudId: string, run: (cloud: ReadyCloud) => Promise<T>): Promise<T> => {
        const ready = readyCloud(cloudId);
        try {
            return await run(ready);
        } finally {
            await ready.cloud.refresh();
        }
    }, [readyCloud]);

    const remove = React.useCallback((cloudId: string, cloudWorkbookId: string) => change(cloudId, async ({ query, database }) => {
        if (runtime == null) throw new Error('the workbooks need a RuntimeProvider');
        await deleteCloudWorkbook(runtime.core, query, cloudWorkbookId, { database });
        logger.info('Deleted a published workbook', { cloudId, cloudWorkbookId }, LOG_CTX);
    }), [change, logger, runtime]);

    const list = React.useCallback(async (cloudId: string, request: CloudListRequest, signal?: AbortSignal) => {
        const { query, database } = readyCloud(cloudId);
        return await listCloudEntries(query, request, { database, signal });
    }, [readyCloud]);
    const folderPath = React.useCallback(async (cloudId: string, folderId: string, signal?: AbortSignal) => {
        const { query, database } = readyCloud(cloudId);
        return await readCloudFolderPath(query, folderId, { database, signal });
    }, [readyCloud]);
    const listVersions = React.useCallback(async (cloudId: string, cloudWorkbookId: string, signal?: AbortSignal) => {
        const { query, database } = readyCloud(cloudId);
        return await listCloudWorkbookVersions(query, cloudWorkbookId, { database, signal });
    }, [readyCloud]);

    // A change of the folders is followed by a look at the cloud, its listings read again
    const createFolder = React.useCallback((cloudId: string, name: string, parentId: string | null) => change(cloudId, async ({ query, database }) => {
        const folder = await createCloudFolder(query, name, parentId, { database });
        logger.info('Created a cloud folder', { cloudId, folderId: folder.folderId }, LOG_CTX);
        return folder;
    }), [change, logger]);
    const renameFolder = React.useCallback((cloudId: string, folderId: string, name: string) => change(cloudId, async ({ query, database }) => {
        await renameCloudFolder(query, folderId, name, { database });
    }), [change]);
    const deleteFolder = React.useCallback((cloudId: string, folderId: string) => change(cloudId, async ({ query, database }) => {
        await deleteCloudFolder(query, folderId, { database });
        logger.info('Deleted a cloud folder', { cloudId, folderId }, LOG_CTX);
    }), [change, logger]);
    const move = React.useCallback((cloudId: string, cloudWorkbookId: string, folderId: string | null) => change(cloudId, async ({ query, database }) => {
        await moveCloudWorkbook(query, cloudWorkbookId, folderId, { database });
        logger.info('Moved a published workbook', { cloudId, cloudWorkbookId, folderId: folderId ?? 'top' }, LOG_CTX);
    }), [change, logger]);
    const moveFolder = React.useCallback((cloudId: string, folderId: string, parentId: string | null) => change(cloudId, async ({ query, database }) => {
        await moveCloudFolder(query, folderId, parentId, { database });
        logger.info('Moved a cloud folder', { cloudId, folderId, parentId: parentId ?? 'top' }, LOG_CTX);
    }), [change, logger]);

    return React.useMemo(() => ({
        isReady, open, importPreview, discardPreview, publish, remove, list, folderPath, listVersions, createFolder, renameFolder, deleteFolder, move, moveFolder,
    }), [isReady, open, importPreview, discardPreview, publish, remove, list, folderPath, listVersions, createFolder, renameFolder, deleteFolder, move, moveFolder]);
}

/// Discard a preview once another workbook is shown. A preview that was never shown is left alone, it may just have
/// been opened and the navigation to it is on its way.
export function useCloudPreviewCleanup(currentWorkbookId: string | null, workbooks: Iterable<WorkbookScripts>, discard: (workbookId: string) => Promise<void>): void {
    const shown = React.useRef(new Set<string>());
    const previewKey = [...workbooks].filter(isCloudPreview).map(workbook => workbook.workbookId).join(',');
    React.useEffect(() => {
        if (currentWorkbookId == null) return;
        // The ids of workbooks are UUIDs, the key lists them without ambiguity
        const previews = previewKey === '' ? [] : previewKey.split(',');
        if (previews.includes(currentWorkbookId)) shown.current.add(currentWorkbookId);
        for (const workbookId of previews) {
            if (workbookId !== currentWorkbookId && shown.current.has(workbookId)) {
                shown.current.delete(workbookId);
                void discard(workbookId);
            }
        }
    }, [currentWorkbookId, previewKey, discard]);
}

/// Discards the cloud previews that were left, once for the app
export const CloudPreviewCleanup: React.FC = () => {
    const route = useRouteContext();
    const workbooks = useWorkbooks();
    const { discardPreview } = useCloudWorkbooks();
    useCloudPreviewCleanup(route.workbookId, workbooks.values(), discardPreview);
    return null;
};
