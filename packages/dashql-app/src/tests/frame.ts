import coreWasmUrl from '@akohn/dashql/wasm?url';
// Tests that measure text need the fonts and the tokens of the app, the default font of the browser has other widths
import '@akohn/dashql-react/fonts/fonts.css';
import '@akohn/dashql-react/styles/colors.css';
import '@akohn/dashql-react/styles/tokens.css';
import { installSharedCoreTestPool } from './core_pool.js';
import { OPFS_TESTS_FOLDER, setOPFSAppFolder } from '@akohn/dashql/platform/opfs_root';
import * as core from '@akohn/dashql';

import {
    BROWSER_TEST_MESSAGE_SOURCE,
    type BrowserTestCase,
    type BrowserTestFrameEvent,
    type SerializedTestError,
} from './protocol.js';
import { BROWSER_TEST_FILES, getBrowserTestModule } from './test_modules.js';
import {
    loadBrowserMocha,
    type BrowserMocha,
    type BrowserMochaRunner,
    type BrowserMochaSuite,
    type BrowserMochaTest,
} from './mocha_browser.js';

const params = new URLSearchParams(location.search);
const requestedFiles = params.getAll('file');
const files = requestedFiles.length > 0 ? requestedFiles : BROWSER_TEST_FILES;

function serializeError(error: unknown): SerializedTestError {
    if (error instanceof Error) {
        return { message: error.message, name: error.name, stack: error.stack ?? null };
    }
    if (error && typeof error === 'object') {
        const value = error as { message?: unknown; name?: unknown; stack?: unknown };
        return {
            message: typeof value.message === 'string' ? value.message : String(error),
            name: typeof value.name === 'string' ? value.name : 'Error',
            stack: typeof value.stack === 'string' ? value.stack : null,
        };
    }
    return { message: String(error), name: 'Error', stack: null };
}

function send(event: BrowserTestFrameEvent): void {
    window.parent.postMessage({ source: BROWSER_TEST_MESSAGE_SOURCE, event }, location.origin);
}

function testFile(test: BrowserMochaTest): string {
    if (test.__dashqlFile) return test.__dashqlFile;
    let suite = test.parent;
    while (suite) {
        if (suite.__dashqlFile) return suite.__dashqlFile;
        suite = suite.parent;
    }
    return '<unknown>';
}

async function setupBrowserTestEnvironment(): Promise<void> {
    const globals = globalThis as typeof globalThis & {
        DASHQL_PRECOMPILED?: Promise<Uint8Array>;
        __DASHQL_TEST_HYPERDB_CLIENT__?: typeof globalThis.__DASHQL_TEST_HYPERDB_CLIENT__;
        IS_REACT_ACT_ENVIRONMENT?: boolean;
    };
    globals.IS_REACT_ACT_ENVIRONMENT = true;
    // The tests share the origin and its OPFS with the app, they keep their files in a folder of their own
    setOPFSAppFolder(OPFS_TESTS_FOLDER);
    const parent = window.parent as typeof window.parent & typeof globalThis;
    globals.DASHQL_PRECOMPILED = parent.DASHQL_PRECOMPILED ?? fetch(coreWasmUrl).then(response => response.bytes());
    globals.__DASHQL_TEST_CORE_FACTORY__ = parent.__DASHQL_TEST_CORE_FACTORY__;
    globals.__DASHQL_TEST_HYPERDB_CLIENT__ = parent.__DASHQL_TEST_HYPERDB_CLIENT__;
    installSharedCoreTestPool();
    // The core of the page, instantiated once before the tests
    await core.DashQL.create({ wasmBinary: await globals.DASHQL_PRECOMPILED! });
    // A font that loads during a test changes the sizes that the test measured before
    await Promise.all(Array.from(document.fonts, face => face.load()));
    if (typeof ResizeObserver === 'undefined') {
        globals.ResizeObserver = class ResizeObserverMock {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
    }
}

async function run(): Promise<void> {
    const tests = new Map(files.map(file => [file, new Map<string, BrowserTestCase>()]));
    const importFailures = new Map<string, SerializedTestError>();
    let mocha: BrowserMocha;
    let disposeHyperDBPool: (() => void) | null = null;
    let vitestCompat: typeof import('./vitest_compat.js');
    try {
        await setupBrowserTestEnvironment();
        const { installSharedHyperDBTestPool } = await import('./hyperdb_pool.js');
        const hyperDBPool = installSharedHyperDBTestPool();
        disposeHyperDBPool = hyperDBPool.dispose;
        mocha = await loadBrowserMocha();
        mocha.setup({
            checkLeaks: false,
            failZero: true,
            // A .only of a file would run it alone and pass the run
            forbidOnly: true,
            reporter: BrowserBridgeReporter,
            timeout: 60_000,
            ui: 'bdd',
        });
        vitestCompat = await import('./vitest_compat.js');
        if (requestedFiles.length === 0) {
            await import('./test_bundle.js');
        } else {
            // One at a time, the files register their tests when they load and a run should keep its order
            for (const file of files) {
                const load = getBrowserTestModule(file);
                if (!load) {
                    importFailures.set(file, serializeError(new Error(`Unknown browser test file: ${file}`)));
                    continue;
                }
                try {
                    await load();
                } catch (error) {
                    importFailures.set(file, serializeError(error));
                }
            }
        }
        await new Promise<void>(resolve => {
            mocha.run(resolve);
            // The reporter fails the file of an uncaught error. Mocha fails the current test, and aborts the run when it
            // already passed, so the files after it wouldn't run.
            window.onerror = null;
        });
        await disposeHyperDBPool();
        send({ type: 'run-end' });
    } catch (error) {
        try {
            globalThis.__DASHQL_TEST_RESET_CORE_INSTANCE__?.();
            disposeHyperDBPool?.();
        } catch {
            // Preserve the original runner failure.
        }
        // The error once, e.g. an engine that didn't start, the other files point to it
        const serialized = serializeError(error);
        files.forEach((file, index) => {
            const message = `The test frame failed before the tests ran, see the error of ${files[0]}`;
            send({
                type: 'file-end',
                result: { duration: 0, error: index === 0 ? serialized : { message, name: 'Error', stack: null }, file, status: 'failed', tests: [] },
            });
        });
        send({ type: 'run-end' });
    }

    function BrowserBridgeReporter(runner: BrowserMochaRunner): void {
        const events = globalThis.Mocha.Runner.constants;
        const totals = new Map<string, number>();
        const testIds = new WeakMap<BrowserMochaTest, string>();
        const fileStartedAt = new Map<string, number>();
        const failed = new Set<string>();
        const started = new Set<string>();
        const reported = new Set<string>();
        /// The errors of a file besides those of its tests: uncaught errors, what it left behind
        const fileErrors = new Map<string, SerializedTestError[]>();
        /// The file that runs, or ran last, and the test or hook that runs. An error before the first file fails the first.
        let runningFile: string | null = null;
        let runningTest: string | null = null;
        forEachTest(test => {
            const file = testFile(test);
            const index = totals.get(file) ?? 0;
            totals.set(file, index + 1);
            testIds.set(test, `${file}\0${index}`);
        });

        runner.on(events.EVENT_SUITE_BEGIN, (suite: BrowserMochaSuite) => {
            const file = suite.__dashqlFile;
            if (!file || started.has(file)) return;
            started.add(file);
            runningFile = file;
            vitestCompat.beginTestFile(file);
            fileStartedAt.set(file, performance.now());
            send({ type: 'file-start', file });
        });
        runner.on(events.EVENT_HOOK_BEGIN, hook => { runningTest = hook.titlePath().join(' > '); });
        runner.on(events.EVENT_HOOK_END, () => { runningTest = null; });
        runner.on(events.EVENT_TEST_END, () => { runningTest = null; });
        runner.on(events.EVENT_TEST_BEGIN, test => {
            const file = testFile(test);
            runningTest = test.titlePath().join(' > ');
            if (!started.has(file)) {
                started.add(file);
                runningFile = file;
                fileStartedAt.set(file, performance.now());
                send({ type: 'file-start', file });
            }
            const titlePath = test.titlePath();
            const result: BrowserTestCase = {
                duration: null,
                error: null,
                id: testIds.get(test) ?? `${file}\0running\0${tests.get(file)?.size ?? 0}`,
                status: 'running',
                title: test.title,
                titlePath,
            };
            tests.get(file)?.set(result.id, result);
        });
        runner.on(events.EVENT_TEST_PASS, test => finishTest(test, 'passed'));
        runner.on(events.EVENT_TEST_PENDING, test => finishTest(test, 'skipped'));
        runner.on(events.EVENT_TEST_FAIL, (test, error) => {
            failed.add(testFile(test));
            finishTest(test, 'failed', error);
        });
        runner.on(events.EVENT_SUITE_END, (suite: BrowserMochaSuite) => {
            const file = suite.__dashqlFile;
            if (file) {
                globalThis.__DASHQL_TEST_RESET_CORE_INSTANCE__?.();
                const leftovers = vitestCompat.endTestFile();
                if (leftovers) addFileError(file, leftovers);
                reportFile(file);
            }
        });

        // An error that nothing caught or a rejection that nothing handled fails the file that runs, or that ran last if
        // it arrives between two files. The driver sees it as an error of the page too, without the file.
        window.addEventListener('error', event => {
            // The browsers report a resize that a ResizeObserver callback causes in the same frame, which is none
            if (event.message === 'ResizeObserver loop completed with undelivered notifications.') return;
            failRunningFile(event.error ?? new Error(event.message));
        });
        window.addEventListener('unhandledrejection', event => failRunningFile(event.reason));
        runner.on(events.EVENT_RUN_END, () => {
            for (const file of files) reportFile(file);
        });

        function addFileError(file: string, error: unknown): void {
            fileErrors.set(file, [...fileErrors.get(file) ?? [], serializeError(error)]);
        }

        function failRunningFile(error: unknown): void {
            const file = runningFile ?? files[0];
            const serialized = serializeError(error);
            const during = runningTest == null ? 'between its tests' : `while "${runningTest}" ran`;
            addFileError(file, { ...serialized, message: `Uncaught ${serialized.message}, ${during}` });
            // A file that ended already is reported again
            if (reported.delete(file)) reportFile(file);
        }

        function reportFile(file: string): void {
            if (reported.has(file)) return;
            reported.add(file);
            const values = [...(tests.get(file)?.values() ?? [])];
            const total = totals.get(file) ?? 0;
            const errors = [...fileErrors.get(file) ?? []];
            const importFailure = importFailures.get(file);
            if (importFailure) errors.unshift(importFailure);
            else if (total === 0) errors.push(serializeError(new Error(`No tests registered for ${file}`)));
            // The run ended before the tests of the file ran, or a hook failed before them
            else if (values.length < total && !failed.has(file)) {
                errors.push(serializeError(new Error(`${values.length} of the ${total} tests of ${file} ran`)));
            }
            const startedAt = fileStartedAt.get(file);
            send({
                type: 'file-end',
                result: {
                    duration: startedAt == null ? 0 : performance.now() - startedAt,
                    error: errors.length === 0 ? null : {
                        message: errors.map(error => error.message).join('\n\n'),
                        name: errors[0].name,
                        stack: errors.map(error => error.stack ?? `${error.name}: ${error.message}`).join('\n\n'),
                    },
                    file,
                    status: errors.length === 0 && !failed.has(file) ? 'passed' : 'failed',
                    tests: values,
                },
            });
        }

        function finishTest(test: BrowserMochaTest, status: BrowserTestCase['status'], error?: Error): void {
            const file = testFile(test);
            const titlePath = test.titlePath();
            const id = testIds.get(test) ?? `${file}\0failure\0${tests.get(file)?.size ?? 0}`;
            const result: BrowserTestCase = {
                duration: test.duration ?? null,
                error: error ? serializeError(error) : null,
                id,
                status,
                title: test.title,
                titlePath,
            };
            tests.get(file)?.set(id, result);
        }

        function forEachTest(visit: (test: BrowserMochaTest) => void): void {
            const walk = (suite: BrowserMochaSuite): void => {
                suite.tests.forEach(visit);
                suite.suites.forEach(walk);
            };
            walk(mocha.suite);
        }
    }
}

void run();
