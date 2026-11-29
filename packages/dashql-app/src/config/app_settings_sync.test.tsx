import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppSettingsSync, useAppSettingsReady } from './app_settings_sync.js';
import { AppConfigProvider, useAppConfig, useAppReconfigure, type AppConfig } from './app_config.js';
import { FlavorProvider, useAppFlavor } from './flavor_provider.js';
import { DASHQL_FLAVOR, DBCOM_FLAVOR, type AppFlavor } from './flavors.js';
import { LoggerProvider, useLogger } from '../host/logger_provider.js';
import type { Logger } from '@akohn/dashql/platform/logger/logger';
import { StorageProvider } from '../storage/storage_provider.js';
import { WorkbookTestBackend } from '@akohn/dashql/platform/testing/workbook_test_backend';
import { applyFlavorToDocument } from './flavor_resolution.js';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';

describe('AppSettingsSync', () => {
    let root: ReturnType<typeof createTestRoot>;
    let backend: WorkbookTestBackend;
    let config: AppConfig | null;
    let ready: boolean;
    let flavor: AppFlavor;
    let logger: Logger;
    let reconfigure: ReturnType<typeof useAppReconfigure>;

    function Capture() {
        config = useAppConfig();
        ready = useAppSettingsReady();
        flavor = useAppFlavor();
        logger = useLogger();
        reconfigure = useAppReconfigure();
        return null;
    }

    async function render(requested: AppFlavor | null = null) {
        await root.render(
            <LoggerProvider>
                <FlavorProvider requested={requested}>
                    <AppConfigProvider>
                        <StorageProvider backend={backend}>
                            <AppSettingsSync>
                                <Capture />
                            </AppSettingsSync>
                        </StorageProvider>
                    </AppConfigProvider>
                </FlavorProvider>
            </LoggerProvider>,
        );
    }

    const records = () => [...Array(logger.buffer.length).keys()].map(i => logger.buffer.at(i)!);

    beforeEach(() => {
        root = createTestRoot();
        backend = new WorkbookTestBackend();
        config = null;
        ready = false;
    });

    afterEach(() => {
        root.unmount();
        // The flavors brand the document, the other tests expect the default flavor
        applyFlavorToDocument(DASHQL_FLAVOR);
        vi.restoreAllMocks();
    });

    it('hydrates the stored settings and drops the retired ones', async () => {
        const stored = {
            keywordCase: 'upper',
            flavor: DBCOM_FLAVOR.id,
            lastOpenedWorkbookId: 'retired',
            aiProvider: { apiKey: 'secret' },
            experimental_dashboards: true,
            experimental_dataflow: false,
            agentWorkbooks: ['workbook-a'],
            agentEnabled: true,
            agentPort: 9010,
        } as NonNullable<AppConfig['settings']>;
        backend.appSettings = stored;
        await render();
        expect(ready).toBe(false);
        await vi.waitFor(() => expect(ready).toBe(true));
        expect(config!.settings?.keywordCase).toBe('upper');
        // The settings of config.json that the stored ones leave out stay
        const downloaded = await (await fetch(new URL('../../static/config.json', import.meta.url) as unknown as string)).json() as AppConfig;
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
        expect(flavor.id).toBe(DBCOM_FLAVOR.id);
    });

    it('hydrates the former window layouts as the devices they showed', async () => {
        const hydrate = async (stored: object) => {
            root.unmount();
            root = createTestRoot();
            ready = false;
            backend.appSettings = stored as NonNullable<AppConfig['settings']>;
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

    it('keeps the flavor that the url requests', async () => {
        backend.appSettings = { flavor: DBCOM_FLAVOR.id };
        await render(DASHQL_FLAVOR);
        await vi.waitFor(() => expect(ready).toBe(true));
        expect(config!.settings?.flavor).toBe(DBCOM_FLAVOR.id);
        expect(flavor.id).toBe(DASHQL_FLAVOR.id);
    });

    it('persists the changed settings once hydrated', async () => {
        await render();
        await vi.waitFor(() => expect(ready).toBe(true));

        act(() => reconfigure(c => c == null ? null : { ...c, settings: { ...c.settings, scriptDebugMode: true, flavor: DBCOM_FLAVOR.id } }));
        // The settings select the flavor right away
        expect(flavor.id).toBe(DBCOM_FLAVOR.id);
        // The settings are saved after the changes pause
        await vi.waitFor(() => expect(backend.appSettings?.scriptDebugMode).toBe(true));
        expect(backend.appSettings?.flavor).toBe(DBCOM_FLAVOR.id);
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
