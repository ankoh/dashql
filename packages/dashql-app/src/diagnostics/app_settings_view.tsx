import * as React from 'react';
import * as styles from './app_settings_view.module.css';

import { XIcon } from '@akohn/dashql-react/components/symbol_icon';
import { Button, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { ToggleSwitch } from '@akohn/dashql-react/components/toggle_switch';
import { SegmentedControl } from '@akohn/dashql-react/components/segmented_control';

import { AppConfig, AppSettings as AppSettingsValue, useAppConfig, useAppReconfigure } from '../config/app_config.js';
import { useAppSetupConfirmation } from '../app/loading/app_setup.js';
import { useLogger } from '../host/logger_provider.js';
import { LogLevel } from '@akohn/dashql/platform/logger/log_buffer';
import { useStorageReader } from '../storage/storage_provider.js';
import { useDropAllCloudDatabases } from '../connections/connection_deletion.js';
import { AppFlavor, FLAVORS } from '../config/flavors.js';
import { useAppFlavor, useRequestedAppFlavor } from '../config/flavor_provider.js';
import { useAppRestart } from '../host/app_hand_over.js';
import { reloadPage } from '../host/reload_page.js';
import { useColorSchemeSetting } from '../config/color_scheme.js';
import { ColorScheme } from '@akohn/dashql-react/theme/color_scheme';
import type { Device } from '../config/app_settings.js';
import { deviceOfEnvironment, deviceOfSettings } from '../app/window_layout.js';

/// The boolean settings that the panel toggles directly
type ToggleSettingKey =
    | 'scriptDebugMode'
    | 'formattingDebugMode'
    | 'forceReLogin'
    | 'cloudEnabled'
    | 'experimental_file_attachments';

/// The devices that the app is laid out for, the one that it runs on first
const DEVICES: { device: Device | null; label: string }[] = [
    { device: null, label: 'Auto' },
    { device: 'desktop', label: 'Desktop' },
    { device: 'mac', label: 'macOS' },
    { device: 'phone', label: 'Phone' },
];

const DEVICE_LABELS: Record<Device, string> = { desktop: 'Desktop', mac: 'macOS', phone: 'Phone' };

const LOG_LEVELS = [
    { level: LogLevel.Trace, label: 'Trace' },
    { level: LogLevel.Debug, label: 'Debug' },
    { level: LogLevel.Info, label: 'Info' },
    { level: LogLevel.Warn, label: 'Warn' },
    { level: LogLevel.Error, label: 'Error' },
];

function SettingsSection(props: { title: string; hideTitle?: boolean; children: React.ReactNode; }) {
    return (
        <section className={styles.settings_section} aria-label={props.title}>
            {!props.hideTitle && <h3 className={styles.section_title}>{props.title}</h3>}
            <div className={styles.settings_container}>
                {props.children}
            </div>
        </section>
    );
}

export function AppSettings(props: { onClose: () => void; }) {
    const config = useAppConfig();
    const reconfigure = useAppReconfigure();
    const confirmFinishedSetup = useAppSetupConfirmation();
    const logger = useLogger();
    const storageReader = useStorageReader();
    const dropAllCloudDatabases = useDropAllCloudDatabases();
    const restartApp = useAppRestart();

    const [isClearing, setIsClearing] = React.useState(false);
    const [isRestarting, setIsRestarting] = React.useState(false);

    /// Toggle a setting, an unset setting is off
    const toggleSetting = React.useCallback((key: ToggleSettingKey) => {
        reconfigure((value: AppConfig | null) => (value == null ? null : {
            ...value,
            settings: { ...(value.settings ?? {}), [key]: !value.settings?.[key] },
        }));
    }, [reconfigure]);
    // The embedded database reads the backend when it starts, the app restarts to apply it.
    // The restart stops the writers like a hand over to another tab: the database cancels its running queries,
    // e.g. of the log monitors, and drops the computed tables.
    const toggleExperimentalWasmBackend = React.useCallback(async () => {
        if (config == null) return;
        const enabled = !config.settings?.experimental_wasm_backend;
        const confirmed = confirm(
            `${enabled ? "Enabling" : "Disabling"} the experimental wasm backend restarts the app. Running queries are cancelled and computed results are lost.\n\nRestart now?`
        );
        if (!confirmed) return;
        const settings: AppSettingsValue = { ...(config.settings ?? {}), experimental_wasm_backend: enabled };
        setIsRestarting(true);
        try {
            // The restart reloads the tab before the settings sync would persist the settings
            await storageReader.backend.saveAppSettings(settings);
            reconfigure((value: AppConfig | null) => (value == null ? null : { ...value, settings }));
            await restartApp();
        } catch (error) {
            logger.warn("Failed to restart the app", {
                error: error instanceof Error ? error.message : String(error)
            }, "app_settings");
            setIsRestarting(false);
        }
    }, [config, reconfigure, restartApp, storageReader, logger]);
    const revertSetupConfirmation = React.useCallback(() => {
        // Pause after the setup, the app shows the setup page again until the user confirms it
        reconfigure((value: AppConfig | null) => (value == null ? null : {
            ...value,
            settings: {
                ...(value.settings ?? {}),
                pauseAfterAppSetup: true,
            }
        }));
        confirmFinishedSetup(false);
    }, [reconfigure, confirmFinishedSetup]);

    const minLogLevel = config?.settings?.minLogLevel ?? LogLevel.Info;
    const keywordCase = config?.settings?.keywordCase === 'upper' ? 'upper' : 'lower';
    const setKeywordCase = (value: 'lower' | 'upper') => {
        reconfigure(config => config == null ? null : {
            ...config,
            settings: { ...config.settings, keywordCase: value },
        });
    };
    const device = deviceOfSettings(config?.settings);
    // The device replaces the former window layout and the former switch of the macOS layout
    const setDevice = (next: Device | null) => {
        reconfigure(config => config == null ? null : {
            ...config,
            settings: { ...config.settings, device: next ?? undefined, windowLayout: undefined, macWindowLayout: undefined },
        });
    };
    const flavor = useAppFlavor();
    const flavorRequested = useRequestedAppFlavor() != null;
    const flavors = [...FLAVORS.values()];
    const setFlavor = (next: AppFlavor) => {
        reconfigure(config => config == null ? null : {
            ...config,
            settings: { ...config.settings, flavor: next.id },
        });
    };
    const setMinLogLevel = React.useCallback((level: LogLevel) => {
        reconfigure((value: AppConfig | null) => (value == null ? null : {
            ...value,
            settings: {
                ...(value.settings ?? {}),
                minLogLevel: level,
            }
        }));
    }, [reconfigure]);

    const clearStorage = React.useCallback(async () => {
        if (!storageReader.backend.clearAllStorage) {
            logger.warn("clearAllStorage not supported by storage backend", {}, "app_settings");
            return;
        }

        const confirmed = confirm(
            "This will delete ALL stored data including all connections, workbooks, and scripts. This action cannot be undone.\n\nAre you sure you want to clear all storage?"
        );

        if (!confirmed) {
            return;
        }

        try {
            setIsClearing(true);
            logger.info("Clearing all storage", {}, "app_settings");
            // The engine holds the databases of the local clouds open until they are dropped
            await dropAllCloudDatabases();
            await storageReader.backend.clearAllStorage();
            logger.info("Storage cleared successfully", {}, "app_settings");
            alert("Storage cleared successfully. The page will now reload.");
            reloadPage();
        } catch (error) {
            logger.warn("Failed to clear storage", {
                error: error instanceof Error ? error.message : String(error)
            }, "app_settings");
            alert(`Failed to clear storage: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setIsClearing(false);
        }
    }, [storageReader, dropAllCloudDatabases, logger]);

    // A row with the name of a boolean setting and its switch
    const toggle = (key: ToggleSettingKey, name: string) => {
        const id = `app-setting-${key}`;
        return (
            <React.Fragment key={key}>
                <div id={id} className={styles.setting_name}>
                    {name}
                </div>
                <div className={styles.setting_switch}>
                    <ToggleSwitch
                        size="medium"
                        checked={config?.settings?.[key] ?? false}
                        onClick={() => toggleSetting(key)}
                        disabled={config == null}
                        aria-labelledby={id}
                    />
                </div>
            </React.Fragment>
        );
    };

    const [colorScheme, setColorScheme] = useColorSchemeSetting();
    const colorSchemes: [ColorScheme | null, string][] = [[null, 'System'], ['light', 'Light'], ['dark', 'Dark']];

    return (
        <div className={styles.settings_root}>
            <div className={styles.header_container}>
                <div className={styles.header_left_container}>
                    <div className={styles.title}>App Settings</div>
                </div>
                <div className={styles.header_right_container}>
                    <IconButton
                        variant={ButtonVariant.Invisible}
                        aria-label="close-overlay"
                        onClick={props.onClose}
                    >
                        <XIcon />
                    </IconButton>
                </div>
            </div>
            <div className={styles.internals_container}>
                <SettingsSection title="General" hideTitle>
                    <div
                        id="app-setting-flavor"
                        className={styles.setting_name}
                        title={flavorRequested ? 'The flavor is set by the url' : undefined}
                    >
                        Flavor
                    </div>
                    <div className={styles.setting_switch}>
                        <SegmentedControl
                            aria-labelledby="app-setting-flavor"
                            onChange={index => setFlavor(flavors[index])}
                        >
                            {flavors.map(f => (
                                <SegmentedControl.Button
                                    key={f.id}
                                    selected={flavor.id === f.id}
                                    disabled={config == null || flavorRequested}
                                >
                                    {f.displayName}
                                </SegmentedControl.Button>
                            ))}
                        </SegmentedControl>
                    </div>
                    <div id="app-setting-color-scheme" className={styles.setting_name}>
                        Color Scheme
                    </div>
                    <div className={styles.setting_switch}>
                        <SegmentedControl
                            aria-labelledby="app-setting-color-scheme"
                            onChange={index => setColorScheme(colorSchemes[index][0])}
                        >
                            {colorSchemes.map(([scheme, name]) => (
                                <SegmentedControl.Button
                                    key={name}
                                    selected={colorScheme === scheme}
                                    disabled={config == null}
                                >
                                    {name}
                                </SegmentedControl.Button>
                            ))}
                        </SegmentedControl>
                    </div>
                    <div id="app-setting-keyword-case" className={styles.setting_name}>
                        SQL Keyword Case
                    </div>
                    <div className={styles.setting_switch}>
                        <SegmentedControl
                            aria-labelledby="app-setting-keyword-case"
                            onChange={index => setKeywordCase(index === 0 ? 'lower' : 'upper')}
                        >
                            <SegmentedControl.Button selected={keywordCase === 'lower'} disabled={config == null}>
                                Lowercase
                            </SegmentedControl.Button>
                            <SegmentedControl.Button selected={keywordCase === 'upper'} disabled={config == null}>
                                Uppercase
                            </SegmentedControl.Button>
                        </SegmentedControl>
                    </div>
                </SettingsSection>
                <SettingsSection title="Layout">
                    <div
                        id="app-setting-device"
                        className={styles.setting_name}
                        title={`The device that the app is laid out for, Auto for the one it runs on: ${DEVICE_LABELS[deviceOfEnvironment()]}`}
                    >
                        Device
                    </div>
                    <div className={styles.setting_switch}>
                        <SegmentedControl
                            aria-labelledby="app-setting-device"
                            onChange={index => setDevice(DEVICES[index].device)}
                        >
                            {DEVICES.map(({ device: value, label }) => (
                                <SegmentedControl.Button key={label} selected={device === value} disabled={config == null}>
                                    {label}
                                </SegmentedControl.Button>
                            ))}
                        </SegmentedControl>
                    </div>
                </SettingsSection>
                <SettingsSection title="Experimental">
                    {toggle('cloudEnabled', 'Cloud')}
                    {toggle('experimental_file_attachments', 'File Attachments')}
                    <div
                        id="app-setting-experimental-wasm-backend"
                        className={styles.setting_name}
                        title="Runs the embedded Hyper on its experimental wasm backend. Changing it restarts the app."
                    >
                        Wasm Backend
                    </div>
                    <div className={styles.setting_switch}>
                        <ToggleSwitch
                            size="medium"
                            checked={config?.settings?.experimental_wasm_backend ?? false}
                            onClick={toggleExperimentalWasmBackend}
                            disabled={config == null || isRestarting}
                            aria-labelledby="app-setting-experimental-wasm-backend"
                        />
                    </div>
                </SettingsSection>
                <SettingsSection title="Debugging">
                    <div id="app-setting-min-log-level" className={styles.setting_name}>
                        Minimum Log Level
                    </div>
                    <div className={styles.setting_switch}>
                        <SegmentedControl
                            aria-labelledby="app-setting-min-log-level"
                            onChange={index => setMinLogLevel(LOG_LEVELS[index].level)}
                        >
                            {LOG_LEVELS.map(({ level, label }) => (
                                <SegmentedControl.Button key={level} selected={minLogLevel === level}>
                                    {label}
                                </SegmentedControl.Button>
                            ))}
                        </SegmentedControl>
                    </div>
                    {toggle('scriptDebugMode', 'Script Debug Mode')}
                    {toggle('formattingDebugMode', 'Formatting Debug Mode')}
                </SettingsSection>
                <SettingsSection title="Login & Setup">
                    {toggle('forceReLogin', 'Force Re-Login')}
                    <div className={styles.setting_name}>
                        Revert Setup Confirmation
                    </div>
                    <div className={styles.setting_switch}>
                        <Button onClick={revertSetupConfirmation}>
                            Restart
                        </Button>
                    </div>
                </SettingsSection>
                <div className={styles.reset_section}>
                    <div className={styles.reset_actions}>
                        <Button
                            variant={ButtonVariant.Danger}
                            onClick={clearStorage}
                            disabled={isClearing}
                            aria-label="Reset app state"
                        >
                            {isClearing ? "Resetting..." : "Reset App State"}
                        </Button>
                    </div>
                </div>
            </div>
        </div>
    );
}
