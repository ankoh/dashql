import * as React from 'react';
import type { AppStorage } from '@akohn/dashql/platform/storage/app_storage';
import { openPageStorage } from '@akohn/dashql/platform/storage/page_storage';
import { migrateStorage } from '@akohn/dashql/platform/storage/storage_migration';
import { importStorageHandoff } from '@akohn/dashql/platform/storage/storage_handoff';
import { getOPFSRoot } from '@akohn/dashql/platform/opfs_root';
import type { WorkbookTreeFolder } from '@akohn/dashql/platform/storage/workbook_tree';
import { useLogger } from '../host/logger_provider.js';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import { useAppHandOver } from '../host/app_hand_over.js';
import { IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';
import { APP_SETUP_NOT_STARTED, AppSetupPage } from '../app/app_setup_page.js';
import { useDashQLCoreSetup } from '../host/core_provider.js';

const AppStorageContext = React.createContext<AppStorage | null>(null);
/// The status of the migration of the storage at startup, skipped for a provided storage
const StorageMigrationStatusContext = React.createContext<IndicatorStatus>(IndicatorStatus.Skip);

interface StorageProviderProps {
    /// The storage of a test, by default the one of the page
    storage?: AppStorage;
    children?: React.ReactNode;
}

export const StorageProvider: React.FC<StorageProviderProps> = ({ storage: provided, children }) => {
    const logger = useLogger();
    const setupCore = useDashQLCoreSetup();
    const [storage, setStorage] = React.useState<AppStorage | null>(provided ?? null);
    const [migrationStatus, setMigrationStatus] = React.useState<IndicatorStatus>(provided ? IndicatorStatus.Skip : IndicatorStatus.None);
    const [migrationError, setMigrationError] = React.useState<string | null>(null);
    const initialization = React.useRef<Promise<void> | null>(null);

    // Set up the storage of the page if none was provided, with the logger and the core of the render that
    // starts it. The storage is set up once: an effect that runs again (StrictMode, Fast Refresh) keeps the first setup.
    const setUpStorage = React.useEffectEvent((provided: AppStorage | undefined) => {
        if (provided) {
            logger.info("Using provided storage backend", {}, "storage_provider");
            setStorage(provided);
            return;
        }
        if (initialization.current != null) return;

        const initStorage = async () => {
            const initStartTime = performance.now();

            // The storage is brought to the current version before anything reads it, the runtime of the core migrates it
            setMigrationStatus(IndicatorStatus.Running);
            try {
                // The first start of the Tauri app takes the storage that the Electron app handed off, the migration
                // brings it to the current version (docs/wip/tauri_migration.md, phase 3)
                const handoff = globalThis.dashqlHost?.handoffImport;
                if (handoff !== undefined) {
                    const imported = await importStorageHandoff(await setupCore('storage_handoff'), await getOPFSRoot(), handoff);
                    if (imported !== null) {
                        logger.info("Imported the storage of the Electron app", { files: imported.files.length.toString(), version: imported.appVersion }, "storage_provider");
                    }
                }
                const migrated = await migrateStorage(logger, setupCore);
                setMigrationStatus(migrated.steps + migrated.workbooks > 0 ? IndicatorStatus.Succeeded : IndicatorStatus.Skip);
            } catch (error) {
                logger.error("Failed to migrate the storage", { error: stringifyError(error) }, "storage_provider");
                setMigrationStatus(IndicatorStatus.Failed);
                setMigrationError(`The storage could not be migrated: ${stringifyError(error)}`);
                return;
            }

            logger.info("Initializing storage backend", {}, "storage_provider");
            const storage = await openPageStorage(await setupCore('storage_provider'), logger);

            const initDuration = performance.now() - initStartTime;
            logger.info("Storage backend initialized", {
                durationMs: initDuration.toFixed(2)
            }, "storage_provider");

            setStorage(storage);
        };

        initialization.current = initStorage();
    });
    React.useEffect(() => setUpStorage(provided), [provided]);

    // Another tab takes over the app, the migration finishes first. The runtime stops its writer.
    useAppHandOver(async () => {
        await initialization.current;
    });

    if (!storage) {
        // Still migrating or initializing, the app providers below are not set up yet
        return <AppSetupPage status={{ ...APP_SETUP_NOT_STARTED, applyMigrations: migrationStatus }} error={migrationError} showInternals={false} />;
    }

    return (
        <StorageMigrationStatusContext.Provider value={migrationStatus}>
            <AppStorageContext.Provider value={storage}>
                {children}
            </AppStorageContext.Provider>
        </StorageMigrationStatusContext.Provider>
    );
};

/// The status of the migration of the storage at startup
export function useStorageMigrationStatus(): IndicatorStatus {
    return React.useContext(StorageMigrationStatusContext);
}

/// The workbook tree of the storage, the folders and workbooks of the sidebar: a change of the tree renders again, also
/// one of another component
export function useWorkbookTree(storage: AppStorage): WorkbookTreeFolder {
    const subscribe = React.useCallback((listener: () => void) => storage.subscribeWorkbookTree(listener), [storage]);
    return React.useSyncExternalStore(subscribe, () => storage.getWorkbookTree());
}

/// The storage of the app
export function useAppStorage(): AppStorage {
    const storage = React.useContext(AppStorageContext);
    if (!storage) {
        throw new Error('useAppStorage must be used within StorageProvider');
    }
    return storage;
}
