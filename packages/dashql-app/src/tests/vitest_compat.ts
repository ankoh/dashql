import { install, type Clock, type FakeMethod } from '@sinonjs/fake-timers';
import {
    ASYMMETRIC_MATCHERS_OBJECT,
    ChaiStyleAssertions,
    GLOBAL_EXPECT,
    JestAsymmetricMatchers,
    JestChaiExpect,
    JestExtend,
    chai,
    setState,
    type Assertion,
    type ExpectStatic,
    type MatcherState,
} from '@vitest/expect';
import {
    clearAllMocks,
    fn,
    resetAllMocks,
    restoreAllMocks,
    spyOn,
} from '@vitest/spy';
import { getBrowserMocha } from './mocha_browser.js';
import { act } from '@akohn/dashql-react/testing/react_act';

getBrowserMocha();

type BrowserMochaTest = { timeout(milliseconds: number): BrowserMochaTest };
type BrowserMochaTestFunction = {
    (title: string, test?: TestFunction): BrowserMochaTest | undefined;
    skip: BrowserMochaTestFunction;
    only: BrowserMochaTestFunction;
};
type BrowserMochaSuiteFunction = {
    (title: string, suite?: TestFunction): unknown;
    skip: BrowserMochaSuiteFunction;
    only: BrowserMochaSuiteFunction;
};
type BrowserMochaHook = (test: TestFunction) => unknown;

declare global {
    var __DASHQL_CURRENT_TEST_FILE__: string | undefined;
    var __DASHQL_SET_CURRENT_TEST_FILE__: (file: string) => void;
}

const {
    after: mochaAfterAll,
    afterEach: mochaAfterEach,
    before: mochaBeforeAll,
    beforeEach: mochaBeforeEach,
    describe: mochaDescribe,
    it: mochaIt,
} = globalThis as typeof globalThis & {
    after: BrowserMochaHook;
    afterEach: BrowserMochaHook;
    before: BrowserMochaHook;
    beforeEach: BrowserMochaHook;
    describe: BrowserMochaSuiteFunction;
    it: BrowserMochaTestFunction;
};

interface BrowserMochaContext {
    after: BrowserMochaHook;
    afterEach: BrowserMochaHook;
    before: BrowserMochaHook;
    beforeEach: BrowserMochaHook;
    describe: BrowserMochaSuiteFunction;
    it: BrowserMochaTestFunction;
}

const rootContext: BrowserMochaContext = {
    after: mochaAfterAll,
    afterEach: mochaAfterEach,
    before: mochaBeforeAll,
    beforeEach: mochaBeforeEach,
    describe: mochaDescribe,
    it: mochaIt,
};

mochaAfterEach(() => {
    act(() => {});
});

const fileContexts = new Map<string, BrowserMochaContext>();

globalThis.__DASHQL_SET_CURRENT_TEST_FILE__ = (file: string) => {
    globalThis.__DASHQL_CURRENT_TEST_FILE__ = file;
    if (fileContexts.has(file)) return;
    const suite = globalThis.Mocha.Suite.create(getBrowserMocha().suite, file);
    suite.__dashqlFile = file;
    globalThis.Mocha.interfaces.bdd(suite);
    const context = {} as BrowserMochaContext;
    suite.emit(globalThis.Mocha.Suite.constants.EVENT_FILE_PRE_REQUIRE, context, file, getBrowserMocha());
    fileContexts.set(file, context);
};

function currentContext(): BrowserMochaContext {
    return globalThis.__DASHQL_CURRENT_TEST_FILE__
        ? fileContexts.get(globalThis.__DASHQL_CURRENT_TEST_FILE__) ?? rootContext
        : rootContext;
}

chai.use(JestExtend);
chai.use(JestChaiExpect);
chai.use(ChaiStyleAssertions);
chai.use(JestAsymmetricMatchers);

const expect = ((value: unknown, message?: string): Assertion => {
    return chai.expect(value, message) as unknown as Assertion;
}) as ExpectStatic;
Object.assign(expect, chai.expect, (globalThis as typeof globalThis & { [ASYMMETRIC_MATCHERS_OBJECT]: object })[ASYMMETRIC_MATCHERS_OBJECT]);
setState<MatcherState>({ assertionCalls: 0 }, expect);
Object.defineProperty(globalThis, GLOBAL_EXPECT, {
    configurable: true,
    value: expect,
    writable: true,
});

type TestFunction = (...args: unknown[]) => unknown;
type TestOptions = number | { timeout?: number };

function formatCaseTitle(template: string, values: unknown[], index: number): string {
    let valueIndex = 0;
    return template
        .replace(/\$([\w.]+)/g, (_, path: string) => {
            const value = path.split('.').reduce<unknown>((current, key) => {
                return current && typeof current === 'object' ? (current as Record<string, unknown>)[key] : undefined;
            }, values[0]);
            return String(value);
        })
        .replace(/%[sdifjo#]/g, token => {
            if (token === '%#') return String(index);
            return String(values[valueIndex++]);
        });
}

function registerTest(
    kind: 'normal' | 'skip' | 'only',
    title: string,
    optionsOrTest?: TestOptions | TestFunction,
    maybeTest?: TestFunction,
): BrowserMochaTest | undefined {
        const it = currentContext().it;
        const base = kind === 'normal' ? it : it[kind];
        if (typeof optionsOrTest === 'function' || optionsOrTest == null) {
            return base(title, optionsOrTest as TestFunction);
        }
        const test = base(title, maybeTest!);
        const timeout = typeof optionsOrTest === 'number' ? optionsOrTest : optionsOrTest.timeout;
        if (timeout != null && test) test.timeout(timeout);
        return test;
}

function createTestFunction(kind: 'normal' | 'skip' | 'only'): BrowserMochaTestFunction {
    return ((title: string, optionsOrTest?: TestOptions | TestFunction, maybeTest?: TestFunction) =>
        registerTest(kind, title, optionsOrTest, maybeTest)) as BrowserMochaTestFunction;
}

const it = createTestFunction('normal') as BrowserMochaTestFunction & {
        each: (cases: readonly unknown[]) => (title: string, test: TestFunction) => void;
};
it.skip = createTestFunction('skip');
it.only = createTestFunction('only');
it.each = (cases: readonly unknown[]) => {
        return (title: string, test: TestFunction) => {
            cases.forEach((testCase, index) => {
                const values = Array.isArray(testCase) ? testCase : [testCase];
                it(formatCaseTitle(title, values, index), () => test(...values));
            });
        };
};

const test = it as typeof import('vitest').it;
const describe = ((title: string, suite?: TestFunction) => currentContext().describe(title, suite)) as BrowserMochaSuiteFunction;
describe.skip = ((title, suite) => currentContext().describe.skip(title, suite)) as BrowserMochaSuiteFunction;
describe.only = ((title, suite) => currentContext().describe.only(title, suite)) as BrowserMochaSuiteFunction;
const beforeAll = ((test: TestFunction) => currentContext().before(test)) as BrowserMochaHook;
const afterAll = ((test: TestFunction) => currentContext().after(test)) as BrowserMochaHook;
const beforeEach = ((test: TestFunction) => currentContext().beforeEach(test)) as BrowserMochaHook;
const afterEach = ((test: TestFunction) => currentContext().afterEach(test)) as BrowserMochaHook;

let clock: Clock | null = null;
const originalGlobals = new Map<string, PropertyDescriptor | undefined>();

// The timers of the page, also while a test fakes them
const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realNow = performance.now.bind(performance);

/// The own properties of navigator, a test defines e.g. navigator.clipboard for itself
const originalNavigatorProperties = new Set(Object.getOwnPropertyNames(navigator));
/// The elements of the frame page, a file leaves none of its own in the body
const originalBodyChildren = new Set(document.body.children);
/// The containers that a page creates once and keeps, the portal root of the app (components/portal.tsx) and the tooltip
/// of Vega. They are removed at the end of a file without failing it, an overlay left in the portal root fails it.
const SHARED_CONTAINER_IDS = new Set(['__dashqlPortalRoot__', 'vg-tooltip-element']);

/// The stubs of the top level of the test files.
/// Vitest isolates the globals of a test file, here the files share a frame and all load before the first test runs.
/// So the stubs of a file wait for its tests, otherwise the last file that loads would decide for all of them.
const topLevelStubs = new Map<string, [string, unknown][]>();
let testsStarted = false;

function applyStub(name: string, value: unknown): void {
    if (!originalGlobals.has(name)) {
        originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    }
    Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
}

function stubGlobal(name: string, value: unknown): void {
    const file = globalThis.__DASHQL_CURRENT_TEST_FILE__;
    if (testsStarted || !file) {
        applyStub(name, value);
        return;
    }
    topLevelStubs.set(file, [...topLevelStubs.get(file) ?? [], [name, value]]);
}

function unstubAllGlobals(): void {
    for (const [name, descriptor] of originalGlobals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete (globalThis as Record<string, unknown>)[name];
    }
    originalGlobals.clear();
}

/// The tests of a file start, its top level stubs apply until the file ends
export function beginTestFile(file: string): void {
    testsStarted = true;
    globalThis.__DASHQL_CURRENT_TEST_FILE__ = file;
    for (const [name, value] of topLevelStubs.get(file) ?? []) applyStub(name, value);
}

/// The tests of a file ended, the next file starts with the globals, the timers, the spies, the storage and the body of
/// the frame. Returns the error of the elements that the file left in the body, which it removes.
export function endTestFile(): Error | null {
    restoreRealTimers();
    restoreAllMocks();
    unstubAllGlobals();
    for (const name of Object.getOwnPropertyNames(navigator)) {
        if (!originalNavigatorProperties.has(name)) delete (navigator as unknown as Record<string, unknown>)[name];
    }
    localStorage.clear();
    sessionStorage.clear();
    const added = [...document.body.children].filter(child => !originalBodyChildren.has(child));
    for (const child of added) child.remove();
    const leftovers = added.filter(child => !SHARED_CONTAINER_IDS.has(child.id) || (child.id === '__dashqlPortalRoot__' && child.childElementCount > 0));
    if (leftovers.length === 0) return null;
    const elements = leftovers.map(child => child.outerHTML.slice(0, 120)).join('\n');
    return new Error(`The file left ${leftovers.length} elements in the body, unmount its roots and remove their containers:\n${elements}`);
}

/// How long vi.waitFor waits by default. The conditions of the tests wait for workers, Hyper and OPFS, which take
/// seconds on a loaded host; a condition that holds returns at once.
const WAIT_FOR_TIMEOUT = 10_000;

/// Call the callback until it doesn't throw or reject, its last error after the timeout, as vi.waitFor of Vitest.
/// The timeout counts the time the page could run: a stalled event loop (a loaded host, a GC pause) delays the waits,
/// but the code under test needs its own timer turns after the stall, so a wait counts at most its delay and 50ms. It
/// waits on the timers of the page; under fake timers, like vi.waitFor, every check advances the fake clock by the
/// interval.
async function waitFor<T>(callback: () => T | Promise<T>, options: number | { interval?: number; timeout?: number } = {}): Promise<T> {
    const { interval, timeout = WAIT_FOR_TIMEOUT } = typeof options === 'number' ? { interval: undefined, timeout: options } : options;
    // Most conditions hold after a few event loop turns, so without an interval the retries start at once and back off
    let delay = interval ?? 0;
    let elapsed = 0;
    for (;;) {
        clock?.tick(interval ?? 50);
        try {
            return await callback();
        } catch (error) {
            if (elapsed >= timeout) throw error;
        }
        const waitStart = realNow();
        await new Promise(resolve => realSetTimeout(resolve, delay));
        elapsed += Math.min(realNow() - waitStart, delay + 50);
        if (interval == null) delay = Math.min(Math.max(delay * 2, 1), 10);
    }
}

/// The options of vi.useFakeTimers
interface FakeTimerOptions {
    now?: number | Date;
    toFake?: FakeMethod[];
    toNotFake?: FakeMethod[];
    loopLimit?: number;
    shouldAdvanceTime?: boolean;
    advanceTimeDelta?: number;
}

/// Fake the timers like vi.useFakeTimers: all but queueMicrotask and nextTick unless the options name them, the clock
/// starts at the current time. The promises of React and of the tests run on microtasks.
function useFakeTimers(options: FakeTimerOptions = {}): typeof vi {
    clock?.uninstall();
    const { toFake, toNotFake, ...rest } = options;
    clock = install({
        now: Date.now(),
        ...rest,
        ...toFake ? { toFake } : { toNotFake: [...toNotFake ?? [], 'queueMicrotask', 'nextTick'] },
        ignoreMissingTimers: true,
    });
    return vi;
}

function restoreRealTimers(): typeof vi {
    clock?.uninstall();
    clock = null;
    return vi;
}

function unsupportedModuleMocking(): never {
    throw new Error('vi.mock() is not available in the static browser runner; inject the dependency explicitly');
}

const vi = {
    advanceTimersByTime: (milliseconds: number) => clock?.tick(milliseconds),
    // Runs the promise callbacks of every timer before the next one fires
    advanceTimersByTimeAsync: async (milliseconds: number) => { await clock?.tickAsync(milliseconds); },
    advanceTimersToNextTimer: () => { clock?.next(); return vi; },
    clearAllMocks,
    fn,
    hoisted: <T>(factory: () => T): T => factory(),
    mock: unsupportedModuleMocking,
    mocked: <T>(value: T): T => value,
    resetAllMocks,
    restoreAllMocks,
    runAllTimers: () => clock?.runAll(),
    // Runs the timers that are pending now, not the ones that they schedule
    runOnlyPendingTimers: () => { clock?.runToLast(); return vi; },
    spyOn,
    stubGlobal,
    unstubAllGlobals,
    isFakeTimers: () => clock != null,
    useFakeTimers,
    useRealTimers: restoreRealTimers,
    waitFor,
};

Object.assign(globalThis, {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    test,
    vi,
});

export {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    test,
    vi,
};
