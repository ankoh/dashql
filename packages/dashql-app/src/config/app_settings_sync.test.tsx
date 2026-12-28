import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppSettingsSync, useAppSettingsReady } from './app_settings_sync.js';
import { AppConfigProvider, CONFIG_URL, useAppConfig, useAppReconfigure, type AppConfig } from './app_config.js';
import { LoggerProvider, useLogger } from '../host/logger_provider.js';
import type { Logger } from '@akohn/dashql/platform/logger/logger';
import { StorageProvider } from '../storage/storage_provider.js';
import { TestAppStorage } from '@akohn/dashql/platform/testing/test_app_storage';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';

describe('AppSettingsSync', () => {
    let root: ReturnType<typeof createTestRoot>;
    let backend: TestAppStorage;
    let config: AppConfig | null;
    let ready: boolean;
    let logger: Logger;
    let reconfigure: ReturnType<typeof useAppReconfigure>;

    function Capture() {
        config = useAppConfig();
        ready = useAppSettingsReady();
        logger = useLogger();
        reconfigure = useAppReconfigure();
        return null;
    }

    async function render() {
        await root.render(
            <LoggerProvider>
                <AppConfigProvider>
                    <StorageProvider storage={backend}>
                        <AppSettingsSync>
                            <Capture />
                        </AppSettingsSync>
                    </StorageProvider>
                </AppConfigProvider>
            </LoggerProvider>,
        );
    }

    const records = () => [...Array(logger.buffer.length).keys()].map(i => logger.buffer.at(i)!);

    beforeEach(() => {
        root = createTestRoot();
        backend = new TestAppStorage();
        config = null;
        ready = false;
    });

    afterEach(() => {
        root.unmount();
        vi.restoreAllMocks();
    });

    it('hydrates the stored settings and drops the retired ones', async () => {
        const stored = {
            keywordCase: 'upper',
            flavor: 'dbcom',
            lastOpenedWorkbookId: 'retired',
            aiProvider: { apiKey: 'secret' },
            experimental_dashboards: true,
            experimental_dataflow: false,
            agentWorkbooks: ['workbook-a'],
            agentEnabled: true,
            agentPort: 9010,
        } as NonNullable<AppConfig['settings']>;
        await backend.saveAppSettings(stored);
        await render();
        expect(ready).toBe(false);
        await vi.waitFor(() => expect(ready).toBe(true));
        expect(config!.settings?.keywordCase).toBe('upper');
        // The settings of config.json that the stored ones leave out stay
        const downloaded = await (await fetch(CONFIG_URL)).json() as AppConfig;
        for (const [key, value] of Object.entries(downloaded.settings ?? {})) {
            if (!(key in stored)) expect(config!.settings).toHaveProperty(key, value);
        }
        expect(config!.settings).not.toHaveProperty('lastOpenedWorkbookId');
        expect(config!.settings).not.toHaveProperty('aiProvider');
        expect(config!.settings).not.toHaveProperty('experimental_dashboards');
        expect(config!.settings).not.toHaveProperty('experimental_dataflow');
        expect(config!.settings).not.toHaveProperty('agentWorkbooks');
        expect(config!.settings).not.toHaveProperty('agentEnabled');
        expect(config!.settings).not.toHaveProperty('agentPort');
        expect(config!.settings).not.toHaveProperty('flavor');
    });

    it('hydrates the former window layouts as the devices they showed', async () => {
        const hydrate = async (stored: object) => {
            root.unmount();
            root = createTestRoot();
            ready = false;
            await backend.saveAppSettings(stored as NonNullable<AppConfig['settings']>);
            await render();
            await vi.waitFor(() => expect(ready).toBe(true));
            expect(config!.settings).not.toHaveProperty('windowLayout');
            expect(config!.settings).not.toHaveProperty('macWindowLayout');
            return config!.settings?.device;
        };
        expect(await hydrate({ macWindowLayout: true })).toBe('mac');
        expect(await hydrate({ windowLayout: 'mac' })).toBe('mac');
        expect(await hydrate({ windowLayout: 'iphone' })).toBe('phone');
        expect(await hydrate({ windowLayout: 'iphone', macWindowLayout: true })).toBe('phone');
        expect(await hydrate({ macWindowLayout: false })).toBeUndefined();
        // A device that is set wins
        expect(await hydrate({ device: 'desktop', windowLayout: 'iphone' })).toBe('desktop');
    });

    it('persists the changed settings once hydrated', async () => {
        await render();
        await vi.waitFor(() => expect(ready).toBe(true));

        act(() => reconfigure(c => c == null ? null : { ...c, settings: { ...c.settings, scriptDebugMode: true } }));
        // The settings are saved after the changes pause
        await vi.waitFor(async () => expect((await backend.loadAppSettings())?.scriptDebugMode).toBe(true));
    });

    it('logs failures to load and save the settings', async () => {
        vi.spyOn(backend, 'loadAppSettings').mockRejectedValue(new Error('manifest unreadable'));
        const save = vi.spyOn(backend, 'saveAppSettings').mockRejectedValue(new Error('disk full'));
        await render();
        // A failed load still lets the app start
        await vi.waitFor(() => expect(ready).toBe(true));
        // The failures are logged with their errors
        const logged = (error: string) => records().some(r => r.keyValues?.error?.includes(error) === true);
        expect(logged('manifest unreadable')).toBe(true);

        act(() => reconfigure(c => c == null ? null : { ...c, settings: { ...c.settings, scriptDebugMode: true } }));
        await vi.waitFor(() => expect(logged('disk full')).toBe(true));
        expect(save.mock.calls[save.mock.calls.length - 1][0].scriptDebugMode).toBe(true);
    });
});
