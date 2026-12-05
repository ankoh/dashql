// The telemetry events of an instance of the app, see docs/wip/telemetry.md: the telemetry of the runtime with the ids of
// the client and the instance, and the events that only the page knows: the start of the instance, the steps of the
// setup, the time the page is visible
import * as React from 'react';
import type * as core from '@akohn/dashql';
import type { Runtime } from '@akohn/dashql/runtime';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import { cleanUpTelemetryFolder, createRuntimeTelemetry, holdTelemetryLock, readTelemetryClientId, telemetryFolder, uuidv7 } from '@akohn/dashql/platform/telemetry/telemetry_folder';
import { IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';
import { COMPACT_WIDTH_QUERY } from '@akohn/dashql-react/dom/media_query';

import { DASHQL_BUILD_MODE, DASHQL_VERSION } from '../globals.js';
import { useLogger } from '../host/logger_provider.js';

const LOG_CTX = 'telemetry';

/// The telemetry of the instance once the client is read, null where the app records none
export type AppTelemetryState = { ready: false } | { ready: true; telemetry: core.RuntimeTelemetry | null };

/// Without a provider the app records no telemetry, e.g. in the tests of components
const AppTelemetryContext = React.createContext<AppTelemetryState>({ ready: true, telemetry: null });

/// The telemetry of the instance, read once per page load
let setup: Promise<core.RuntimeTelemetry> | null = null;

/// The platform of the app: the web, Electron, or Tauri on macOS or iOS
export function appTelemetryPlatform(): string {
    const host = globalThis.dashqlHost;
    if (host == null) return 'web';
    return host.kind === 'electron' ? 'electron' : `tauri-${host.platform}`;
}

async function setupAppTelemetry(): Promise<core.RuntimeTelemetry> {
    const folder = await telemetryFolder();
    const clientId = await readTelemetryClientId(folder);
    const instanceId = uuidv7();
    // The cleanup of the folder keeps the segment that a running instance writes
    holdTelemetryLock(instanceId);
    void cleanUpTelemetryFolder(folder, { running: [instanceId] }).catch(() => undefined);
    return createRuntimeTelemetry({ folder, clientId, instanceId, appVersion: DASHQL_VERSION, buildMode: DASHQL_BUILD_MODE, platform: appTelemetryPlatform() });
}

/// Records the telemetry of the instance in the telemetry folder of the origin private file system. The runtime waits for it,
/// a folder that can't be read leaves the app without telemetry.
export function AppTelemetryProvider(props: { children: React.ReactNode }) {
    const logger = useLogger();
    const [state, setState] = React.useState<AppTelemetryState>({ ready: false });
    React.useEffect(() => {
        let live = true;
        setup ??= setupAppTelemetry();
        setup.then(
            telemetry => { if (live) setState({ ready: true, telemetry }); },
            error => {
                logger.warn('The app records no telemetry', { error: stringifyError(error) }, LOG_CTX);
                if (live) setState({ ready: true, telemetry: null });
            },
        );
        return () => { live = false; };
    }, [logger]);
    return <AppTelemetryContext.Provider value={state}>{props.children}</AppTelemetryContext.Provider>;
}

/// The telemetry of the instance
export function useAppTelemetry(): AppTelemetryState {
    return React.useContext(AppTelemetryContext);
}

/// The family of the browser, nothing more precise
function browserFamily(): string {
    const brands = (navigator as Navigator & { userAgentData?: { brands?: { brand: string }[] } }).userAgentData?.brands?.map(b => b.brand) ?? [];
    if (brands.includes('Microsoft Edge')) return 'edge';
    if (brands.includes('Google Chrome') || brands.includes('Chromium')) return 'chrome';
    const agent = navigator.userAgent;
    if (/Edg\//.test(agent)) return 'edge';
    if (/Firefox\//.test(agent)) return 'firefox';
    if (/Chrome\//.test(agent)) return 'chrome';
    if (/Safari\//.test(agent)) return 'safari';
    return 'other';
}

/// The family of the operating system
function osFamily(): string {
    const agent = navigator.userAgent;
    if (/iPhone|iPad|iPod/.test(agent)) return 'ios';
    if (/Android/.test(agent)) return 'android';
    if (/Mac OS X|Macintosh/.test(agent)) return navigator.maxTouchPoints > 1 ? 'ios' : 'macos';
    if (/Windows/.test(agent)) return 'windows';
    if (/Linux/.test(agent)) return 'linux';
    return 'other';
}

/// The attributes of `instance_started`
export function instanceStartedAttributes(storageVersion: number): Record<string, string | number> {
    const attributes: Record<string, string | number> = {
        browser: browserFamily(),
        os: osFamily(),
        width_class: window.matchMedia?.(COMPACT_WIDTH_QUERY).matches ? 'compact' : 'expanded',
        cores: navigator.hardwareConcurrency ?? 0,
        storage_version: storageVersion,
    };
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (memory != null) attributes.memory_gb = memory;
    return attributes;
}

/// The events of the page on a runtime: the start of the instance, the time the page is visible. A page that is hidden
/// appends its events right away, a browser may not come back to it.
export function useAppTelemetryEvents(runtime: Runtime): void {
    React.useEffect(() => {
        runtime.telemetry.record({ kind: 'instance_started', attributes: instanceStartedAttributes(runtime.core.storageVersions().storageVersion) });
        let visibleSince: number | null = document.visibilityState === 'visible' ? Date.now() : null;
        const hidden = () => {
            if (visibleSince != null) {
                const now = Date.now();
                runtime.telemetry.record({ kind: 'visible', startedAt: visibleSince, elapsed: (now - visibleSince) / 1000 });
                visibleSince = null;
            }
            void runtime.telemetry.flush();
        };
        const visibilityChanged = () => {
            if (document.visibilityState === 'visible') {
                visibleSince ??= Date.now();
            } else {
                hidden();
            }
        };
        document.addEventListener('visibilitychange', visibilityChanged);
        window.addEventListener('pagehide', hidden);
        return () => {
            document.removeEventListener('visibilitychange', visibilityChanged);
            window.removeEventListener('pagehide', hidden);
        };
    }, [runtime]);
}

/// The steps of the setup of the app as the loading page shows them: when each started and ended
const setupSteps = new Map<string, { startedAt: number; endedAt: number | null; outcome: 'ok' | 'failed' | null }>();
let setupRecorded = false;

/// Note the status of the steps of the setup, the loading page calls it whenever they change. A step starts when it is
/// first seen running or done, and ends when it is first seen done.
export function noteAppSetupStatus(status: Record<string, IndicatorStatus>): void {
    if (setupRecorded) return;
    const now = Date.now();
    for (const [step, value] of Object.entries(status)) {
        if (value !== IndicatorStatus.Running && value !== IndicatorStatus.Succeeded && value !== IndicatorStatus.Failed) continue;
        let entry = setupSteps.get(step);
        if (entry == null) {
            entry = { startedAt: now, endedAt: null, outcome: null };
            setupSteps.set(step, entry);
        }
        if (entry.endedAt == null && value !== IndicatorStatus.Running) {
            entry.endedAt = now;
            entry.outcome = value === IndicatorStatus.Succeeded ? 'ok' : 'failed';
        }
    }
}

/// Record the setup of the app once it opened a workbook: a span from the start of the navigation with the steps that
/// ended as its children. Once per page load.
export function recordAppSetup(runtime: Runtime): void {
    if (setupRecorded) return;
    setupRecorded = true;
    const startedAt = performance.timeOrigin;
    const span = runtime.telemetry.beginSpan({ startedAt });
    if (span == null) return;
    for (const [step, entry] of setupSteps) {
        if (entry.endedAt == null || entry.outcome == null) continue;
        runtime.telemetry.record({
            kind: 'setup_step',
            parent: span,
            startedAt: entry.startedAt,
            elapsed: (entry.endedAt - entry.startedAt) / 1000,
            outcome: entry.outcome,
            attributes: { step },
        });
    }
    runtime.telemetry.record({
        kind: 'setup_done',
        span,
        elapsed: (Date.now() - startedAt) / 1000,
        outcome: 'ok',
        attributes: { workbooks: runtime.store.all('workbook').size },
    });
}
