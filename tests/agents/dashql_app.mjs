// The agents of the DashQL app for the agent integration tests, with a fake page in place of the window and the
// `dashql` command of the app (//packages/dashql-cli:dashql). The host runs a real harness for a question, the agent's
// commands call the page. The host is the one of the Tauri app (//packages/dashql-tauri:agent_driver, the Rust host
// over stdio) when the test runs with --agent-driver=<path>, else the one of the main process of Electron
// (//packages/dashql-native:compile), until Electron goes in phase 4 of docs/wip/tauri_migration.md.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

/// The `dashql` command of the app in the runfiles
export const DASHQL = resolve(process.env.DASHQL_BINARY);

/// The agent host of the Tauri app, packages/dashql-tauri/agent/driver.rs: the members that the tests use
class DriverHost {
    #child;
    #next = 0;
    #pending = new Map();
    #page = null;

    constructor(driver, { root, env, searchPath }) {
        this.#child = spawn(driver, [], { stdio: ['pipe', 'pipe', 'inherit'] });
        this.#child.on('exit', code => {
            for (const { reject } of this.#pending.values()) reject(new Error(`the agent driver exited with ${code}`));
            this.#pending.clear();
        });
        createInterface({ input: this.#child.stdout }).on('line', line => this.#receive(JSON.parse(line)));
        this.#send({ op: 'start', root, dashqlBinary: DASHQL, env, searchPath });
    }

    #send(message) {
        this.#child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    #request(op, fields = {}) {
        const id = this.#next++;
        return new Promise((resolve, reject) => {
            this.#pending.set(id, { resolve, reject });
            this.#send({ id, op, ...fields });
        });
    }

    #receive(message) {
        if (message.type === 'event') this.#page?.event(message.workbookId, message.event);
        else if (message.type === 'call') this.#page?.call(message.call);
        else if (message.type === 'cancelCall') this.#page?.cancelCall(message.callId);
        else if (this.#pending.has(message.id)) {
            const { resolve, reject } = this.#pending.get(message.id);
            this.#pending.delete(message.id);
            if (message.error !== undefined) reject(new Error(message.error));
            else resolve(message.ok);
        }
    }

    info() {
        return this.#request('info');
    }

    /// One page per driver, the one that asks
    ask(question, page) {
        this.#page = page;
        return this.#request('ask', { question });
    }

    stop(workbookId) {
        return this.#request('stop', { workbookId });
    }

    reply(_page, reply) {
        this.#send({ op: 'reply', reply });
    }

    async close() {
        const exited = new Promise(done => this.#child.once('exit', done));
        await this.#request('close');
        this.#child.stdin.end();
        await exited;
    }
}

/// The agent host of the app in `root`, harnesses run with `env` and are found on `searchPath`
async function createHost({ root, env, searchPath }) {
    const driver = process.argv.find(arg => arg.startsWith('--agent-driver='));
    if (driver !== undefined) return new DriverHost(resolve(driver.slice('--agent-driver='.length)), { root, env, searchPath });
    const { AgentHost } = await import(pathToFileURL(resolve('packages/dashql-native/dist/agent/agent_host.js')).href);
    return new AgentHost({ root, dashqlBinary: DASHQL, env, searchPath });
}

/// A page that records the events of the turns and answers the calls of the agent with `answer(call)`, which returns
/// the text of stdout or throws for a failed call
export class FakePage {
    events = [];
    calls = [];
    host = null;
    #stops = [];

    constructor(answer) {
        this.answer = answer;
    }

    event(_workbookId, event) {
        this.events.push(event);
        if (event.event === 'Stop') for (const done of this.#stops.splice(0)) done(event);
    }

    call(call) {
        this.calls.push(call);
        try {
            this.host.reply(this, { callId: call.callId, out: this.answer(call), exit: 0 });
        } catch (error) {
            this.host.reply(this, { callId: call.callId, err: `error: ${error.message}\n`, exit: 1 });
        }
    }

    cancelCall() {}

    /// Resolves with the Stop of the next turn that ends
    stopped() {
        return new Promise(done => this.#stops.push(done));
    }
}

/// The app with its agent host in `root` and a fake page
export async function startDashQLApp({ root, env, searchPath, answer }) {
    const host = await createHost({ root, env, searchPath });
    const page = new FakePage(answer);
    page.host = host;
    return {
        host,
        page,
        /// Ask a question on a workbook and wait until its turn ended, resolves with its events
        async ask(workbookId, harness, question) {
            const first = page.events.length;
            const stopped = page.stopped();
            await host.ask({ workbookId, harness, prompt: question }, page);
            await stopped;
            return page.events.slice(first);
        },
        close: () => host.close(),
    };
}

/// The steps of the events of a turn: the label of every tool and whether it failed, from its end
export function stepsOf(events) {
    return events.filter(event => event.event === 'PostToolUse').map(({ status, error }) => ({ status, failed: error != null }));
}
