import * as React from 'react';

import { useAppConfig, useAppReconfigure } from './app_config.js';
import { useStorageReader } from '../storage/storage_provider.js';
import { useLogger } from '../host/logger_provider.js';
import { applyColorSchemeToDocument } from './color_scheme.js';
import type { Device } from './app_settings.js';

const LOG_CTX = 'app_settings_sync';

type Props = {
    children: React.ReactElement;
};

const APP_SETTINGS_READY_CTX = React.createContext(false);

export const useAppSettingsReady = (): boolean => React.useContext(APP_SETTINGS_READY_CTX);

/// Hydrates AppConfig.settings from the persisted manifest once StorageProvider
/// is ready, and persists subsequent changes back to the manifest.
export const AppSettingsSync: React.FC<Props> = (props: Props) => {
    const config = useAppConfig();
    const reconfigure = useAppReconfigure();
    const storageReader = useStorageReader();
    const logger = useLogger();

    const [hydrated, setHydrated] = React.useState(false);
    const hydrating = React.useRef(false);

    React.useEffect(() => {
        if (hydrating.current) return;
        if (config == null) return;
        hydrating.current = true;
        storageReader.backend.loadAppSettings().then(stored => {
            if (stored != null) {
                logger.info("Hydrated app settings from manifest", {}, LOG_CTX);
                // Drop retired settings, the AI provider settings may hold credentials.
                // The dashboards and the dataflow were experimental views and are always shown now.
                // The settings of the agent bridge went with it, the desktop app runs the agents.
                // The tables always show their column plots.
                // The former window layouts and the former switch of the macOS layout become the devices they showed.
                // The clouds and the flavors are gone.
                const {
                    lastOpenedWorkbookId: _lastOpenedWorkbookId,
                    aiProvider: _aiProvider,
                    experimental_dashboards: _experimentalDashboards,
                    experimental_dataflow: _experimentalDataflow,
                    agentWorkbooks: _agentWorkbooks,
                    agentEnabled: _agentEnabled,
                    agentPort: _agentPort,
                    agentHarness: _agentHarness,
                    agentModel: _agentModel,
                    agentEffort: _agentEffort,
                    enableTableColumnPlots: _enableTableColumnPlots,
                    cloudConnectionIds: _cloudConnectionIds,
                    cloudEnabled: _cloudEnabled,
                    flavor: _flavor,
                    windowLayout,
                    macWindowLayout,
                    ...settings
                } = stored as typeof stored & {
                    lastOpenedWorkbookId?: string;
                    aiProvider?: unknown;
                    experimental_dashboards?: boolean;
                    experimental_dataflow?: boolean;
                    agentWorkbooks?: string[];
                    agentEnabled?: boolean;
                    agentPort?: number;
                    agentHarness?: string;
                    agentModel?: string;
                    agentEffort?: string;
                    enableTableColumnPlots?: boolean;
                    cloudConnectionIds?: string[];
                    cloudEnabled?: boolean;
                    flavor?: string;
                    device?: Device;
                    windowLayout?: 'mac' | 'iphone';
                    macWindowLayout?: boolean;
                };
                if (settings.device == null) {
                    if (windowLayout === 'iphone') settings.device = 'phone';
                    else if (windowLayout === 'mac' || macWindowLayout === true) settings.device = 'mac';
                }
                reconfigure(c => c == null ? null : {
                    ...c,
                    settings: { ...(c.settings ?? {}), ...settings },
                });
            }
        }).catch(e => {
            logger.warn("Failed to load app settings from manifest", { error: String(e) }, LOG_CTX);
        }).finally(() => {
            setHydrated(true);
        });
    }, [config, storageReader, reconfigure, logger]);

    // Apply the color scheme of the settings, the document follows the OS until they are hydrated
    const colorScheme = config?.settings?.colorScheme ?? null;
    React.useLayoutEffect(() => {
        applyColorSchemeToDocument(colorScheme);
    }, [colorScheme]);

    React.useEffect(() => {
        if (!hydrated) return;
        if (config?.settings == null) return;
        const settings = config.settings;
        const handle = setTimeout(() => {
            storageReader.backend.saveAppSettings(settings).catch(e => {
                logger.warn("Failed to persist app settings", { error: String(e) }, LOG_CTX);
            });
        }, 250);
        return () => clearTimeout(handle);
    }, [hydrated, config?.settings, storageReader, logger]);

    return <APP_SETTINGS_READY_CTX.Provider value={hydrated}>{props.children}</APP_SETTINGS_READY_CTX.Provider>;
};
