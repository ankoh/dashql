import {
    ASYMMETRIC_MATCHERS_OBJECT, ChaiStyleAssertions, GLOBAL_EXPECT,
    JestAsymmetricMatchers, JestChaiExpect, JestExtend, chai, setState,
} from '@vitest/expect';
import { clearAllMocks, fn, resetAllMocks, restoreAllMocks, spyOn } from '@vitest/spy';

// The parts of Mocha's browser build that the shim uses
type TestFunction = (...args: unknown[]) => unknown;
interface MochaTest { timeout(milliseconds?: number): unknown }
interface MochaTestFunction {
    (title: string, test?: TestFunction): MochaTest | undefined;
    skip: MochaTestFunction;
    only: MochaTestFunction;
}
interface MochaSuiteFunction {
    (title: string, suite: () => void): unknown;
    skip: MochaSuiteFunction;
    only: MochaSuiteFunction;
}
type MochaHook = (hook: TestFunction) => unknown;
/// The functions of the BDD interface, the globals or those of a file
interface MochaContext {
    describe: MochaSuiteFunction;
    it: MochaTestFunction;
    before: MochaHook;
    after: MochaHook;
    beforeEach: MochaHook;
    afterEach: MochaHook;
}
interface MochaSuite {
    __dashqlFile?: string;
    emit(event: string, ...args: unknown[]): void;
}
type TestOptions = number | { timeout?: number };

// Mocha's browser BDD globals are installed before this module is imported.
const globals = globalThis as typeof globalThis & MochaContext & {
    [ASYMMETRIC_MATCHERS_OBJECT]: object;
    mocha: { suite: MochaSuite };
    Mocha: {
        interfaces: { bdd(suite: MochaSuite): void };
        Suite: { constants: { EVENT_FILE_PRE_REQUIRE: string }; create(parent: MochaSuite, title: string): MochaSuite };
    };
};
chai.use(JestExtend);
chai.use(JestChaiExpect);
chai.use(ChaiStyleAssertions);
chai.use(JestAsymmetricMatchers);
const expect = Object.assign(
    (value: unknown, message?: string) => chai.expect(value, message),
    chai.expect,
    globals[ASYMMETRIC_MATCHERS_OBJECT],
);
setState({ assertionCalls: 0 }, expect);
Object.defineProperty(globalThis, GLOBAL_EXPECT, { configurable: true, value: expect, writable: true });

let context: MochaContext = globals;
export function setTestFile(file: string): void {
    const suite = globals.Mocha.Suite.create(globals.mocha.suite, file);
    suite.__dashqlFile = file;
    globals.Mocha.interfaces.bdd(suite);
    context = {} as MochaContext;
    suite.emit(globals.Mocha.Suite.constants.EVENT_FILE_PRE_REQUIRE, context, file, globals.mocha);
}
const describe = Object.assign(
    (title: string, suite: () => void) => context.describe(title, suite),
    {
        skip: (title: string, suite: () => void) => context.describe.skip(title, suite),
        only: (title: string, suite: () => void) => context.describe.only(title, suite),
    },
);
const beforeAll = (hook: TestFunction) => context.before(hook);
const afterAll = (hook: TestFunction) => context.after(hook);
const beforeEach = (hook: TestFunction) => context.beforeEach(hook);
const afterEach = (hook: TestFunction) => context.afterEach(hook);
function register(base: MochaTestFunction, title: string, optionsOrTest?: TestOptions | TestFunction, maybeTest?: TestFunction): MochaTest | undefined {
    if (typeof optionsOrTest === 'function' || optionsOrTest == null) return base(title, optionsOrTest);
    const test = base(title, maybeTest);
    test?.timeout(typeof optionsOrTest === 'number' ? optionsOrTest : optionsOrTest.timeout);
    return test;
}
const it = Object.assign(
    (title: string, optionsOrTest?: TestOptions | TestFunction, maybeTest?: TestFunction) => register(context.it, title, optionsOrTest, maybeTest),
    {
        skip: (title: string, optionsOrTest?: TestOptions | TestFunction, maybeTest?: TestFunction) => register(context.it.skip, title, optionsOrTest, maybeTest),
        only: (title: string, optionsOrTest?: TestOptions | TestFunction, maybeTest?: TestFunction) => register(context.it.only, title, optionsOrTest, maybeTest),
        each: (cases: readonly unknown[]) => (title: string, test: TestFunction) => {
            cases.forEach((testCase, index) => {
                const values = Array.isArray(testCase) ? testCase : [testCase];
                let valueIndex = 0;
                const name = title.replace(/%[sdifjo#]/g, token => token === '%#' ? String(index) : String(values[valueIndex++]));
                register(context.it, name, () => test(...values));
            });
        },
    },
);
const test = it;
/// Call the callback until it doesn't throw or reject, its last error after the timeout (10s by default, the waits of
/// the tests take seconds on a loaded host), as vi.waitFor of Vitest. The timeout counts the time the page could run: a
/// stalled event loop delays the waits, but the code under test needs its own timer turns after the stall, so a wait
/// counts at most its delay and 50ms. Without an interval the retries start at once and back off.
async function waitFor<T>(callback: () => T | Promise<T>, options: number | { timeout?: number; interval?: number } = {}): Promise<T> {
    const { interval, timeout = 10_000 } = typeof options === 'number' ? { interval: undefined, timeout: options } : options;
    let delay = interval ?? 0;
    let elapsed = 0;
    for (;;) {
        try {
            return await callback();
        } catch (error) {
            if (elapsed >= timeout) throw error;
        }
        const waitStart = performance.now();
        await new Promise(resolve => setTimeout(resolve, delay));
        elapsed += Math.min(performance.now() - waitStart, delay + 50);
        if (interval == null) delay = Math.min(Math.max(delay * 2, 1), 10);
    }
}
const vi = { clearAllMocks, fn, resetAllMocks, restoreAllMocks, spyOn, waitFor };
Object.assign(globalThis, { describe, beforeAll, afterAll, beforeEach, afterEach, expect, it, test, vi });
export { describe, beforeAll, afterAll, beforeEach, afterEach, expect, it, test, vi };
