// The tools that read and change a script of the workbook
import * as core from '@akohn/dashql';

import type { ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import { scriptDisplayName } from '@akohn/dashql/platform/workbook/script_types';
import { runScriptsOf } from '@akohn/dashql/runtime/workbook_run_report';

import { createScriptFormatConfig, formatSqlText, formattingDialectForConnector } from '../../workbook/scripts/script_format.js';
import { diagnosticsText } from '../agent_output.js';
import {
    allowedConnections, EXIT_FAILED, EXIT_OK, fail, namedScript, optionalString, scriptDiagnostics, scriptOf, stringArg, usage, workbookOf,
    type AgentToolHandler,
} from './agent_tool.js';

/// `script read`: the text of a script
export const scriptReadTool: AgentToolHandler = {
    name: 'script read',
    describe: args => `Read ${namedScript(args)}`,
    run(host, call, reply) {
        const workbook = workbookOf(host.runtime, call.workbookId);
        const script = scriptOf(host.runtime, workbook, stringArg(call.args, 'script'));
        const text = script.scriptSession.getText();
        reply.out(text.endsWith('\n') || text.length === 0 ? text : `${text}\n`);
        return EXIT_OK;
    },
};

/// `script edit`: replace the text of a script, or create it, on a connection that the agent may name
export const scriptEditTool: AgentToolHandler = {
    name: 'script edit',
    describe: args => `Write ${namedScript(args)}`,
    async run(host, call, reply) {
        const { runtime } = host;
        const workbook = workbookOf(runtime, call.workbookId);
        // The script of the name as `scriptOf` finds it, or the name of a new script
        const { selected, unknown } = runScriptsOf(runtime.core, workbook, [stringArg(call.args, 'script')]);
        const ref = selected.length === 0 ? null : workbook.scriptRefs[selected[0]];
        const base = unknown[0] ?? '';
        if (ref == null && base.length === 0) usage('missing script');
        const connectionId = optionalString(call.args, 'connection');
        const text = call.input;
        if (text == null) usage('missing input, the text of the script');
        if (connectionId != null) {
            const allowed = allowedConnections(host, workbook);
            if (!allowed.some(connection => connection.connectionId === connectionId)) {
                fail(`you may not use the connection ${connectionId}, the connections that you may use are ${allowed.map(connection => connection.connectionId).join(', ') || 'none'}`);
            }
        }
        let scriptKey: number;
        let created = false;
        if (ref == null) {
            const outcome = runtime.dispatch({ workbook: call.workbookId }, {
                kind: 'createScript',
                value: { base, text, ...(connectionId != null ? { connectionId } : {}) },
            });
            if (!outcome.ok || typeof outcome.id !== 'number') fail(outcome.error ?? 'DashQL could not create the script');
            runtime.flush();
            scriptKey = outcome.id;
            created = true;
        } else {
            scriptKey = ref.scriptId;
            const outcome = runtime.dispatch({ workbook: call.workbookId }, { kind: 'setScriptText', value: { scriptKey, text } });
            if (!outcome.ok) fail(outcome.error ?? 'DashQL could not change the script');
            if (connectionId != null && runtime.store.get('script', scriptKey)?.connectionId !== connectionId) {
                const moved = runtime.dispatch({ workbook: call.workbookId }, { kind: 'setScriptConnection', value: { fileName: ref.fileName, connectionId } });
                if (!moved.ok) fail(moved.error ?? `DashQL could not move the script to ${connectionId}`);
            }
            runtime.flush();
        }
        // The workbook names a new script uniquely, its name may differ from the one of the agent
        const name = Object.entries(runtime.store.get('workbook', call.workbookId)?.scriptRefs ?? {}).find(([, r]) => r.scriptId === scriptKey)?.[0] ?? ref?.fileName ?? base;
        host.onEdited(call.workbookId, name);
        host.onFollow(call.workbookId, scriptKey, 'script');
        const analyzed = await scriptDiagnostics(runtime, call.workbookId, scriptKey);
        const connection = runtime.store.get('script', scriptKey)?.connectionId ?? '?';
        let out = `${created ? 'Created' : 'Changed'} ${scriptDisplayName(name)} on ${connection}`;
        if (created && scriptDisplayName(name) !== base) out += `, DashQL named it ${scriptDisplayName(name)} because ${base} is taken: go on with that name`;
        reply.out(`${out}\n${diagnosticsText(scriptDisplayName(name), analyzed.text, analyzed.diagnostics)}`);
        return EXIT_OK;
    },
};

/// `script move`: move a script in the feed
export const scriptMoveTool: AgentToolHandler = {
    name: 'script move',
    describe: args => `Move ${namedScript(args)}`,
    run(host, call, reply) {
        const { runtime } = host;
        const workbook = workbookOf(runtime, call.workbookId);
        const fileName = scriptOf(runtime, workbook, stringArg(call.args, 'script')).fileName;
        const before = optionalString(call.args, 'before');
        const after = optionalString(call.args, 'after');
        const first = call.args.first === true;
        const last = call.args.last === true;
        if ([before != null, after != null, first, last].filter(Boolean).length !== 1) usage('name one place: before, after, first or last');
        const order = workbook.scriptOrder.filter(name => name !== fileName);
        if (first) order.unshift(fileName);
        else if (last) order.push(fileName);
        else {
            const other = scriptOf(runtime, workbook, (before ?? after)!).fileName;
            if (other === fileName) usage('a script can not move next to itself');
            order.splice(order.indexOf(other) + (after != null ? 1 : 0), 0, fileName);
        }
        const outcome = runtime.dispatch({ workbook: call.workbookId }, { kind: 'reorderScripts', value: { order } });
        if (!outcome.ok) fail(outcome.error ?? 'DashQL could not move the script');
        runtime.flush();
        const moved = runtime.store.get('workbook', call.workbookId)?.scriptOrder ?? order;
        reply.out(`${moved.map(scriptDisplayName).join(', ')}\n`);
        return EXIT_OK;
    },
};

/// `script lint`: the diagnostics of a script
export const scriptLintTool: AgentToolHandler = {
    name: 'script lint',
    describe: args => `Check ${namedScript(args)}`,
    async run(host, call, reply) {
        const workbook = workbookOf(host.runtime, call.workbookId);
        const script = scriptOf(host.runtime, workbook, stringArg(call.args, 'script'));
        const analyzed = await scriptDiagnostics(host.runtime, call.workbookId, script.scriptKey);
        reply.out(diagnosticsText(scriptDisplayName(script.fileName), analyzed.text, analyzed.diagnostics));
        return analyzed.diagnostics.some(diagnostic => diagnostic.severity === 'error') ? EXIT_FAILED : EXIT_OK;
    },
};

/// `script format`: format a script in the dialect of its connection
export const scriptFormatTool: AgentToolHandler = {
    name: 'script format',
    describe: args => `Format ${namedScript(args)}`,
    run(host, call, reply) {
        const { runtime } = host;
        const workbook = workbookOf(runtime, call.workbookId);
        const script = scriptOf(runtime, workbook, stringArg(call.args, 'script'));
        const connectorType = runtime.connection(script.connectionId)?.connectorType as ConnectorType | undefined;
        const config = createScriptFormatConfig(core.buffers.formatting.FormattingMode.PRETTY, false, undefined, undefined, formattingDialectForConnector(connectorType));
        const text = script.scriptSession.getText();
        const formatted = formatSqlText(runtime.core, text, config);
        const name = scriptDisplayName(script.fileName);
        if (formatted == null) fail(`DashQL can not format all of ${name}, it stays as it is`);
        if (formatted === text) {
            reply.out(`${name} is formatted\n`);
            return EXIT_OK;
        }
        const outcome = runtime.dispatch({ workbook: call.workbookId }, { kind: 'setScriptText', value: { scriptKey: script.scriptKey, text: formatted } });
        if (!outcome.ok) fail(outcome.error ?? 'DashQL could not change the script');
        runtime.flush();
        host.onEdited(call.workbookId, script.fileName);
        host.onFollow(call.workbookId, script.scriptKey, 'script');
        reply.out(`Formatted ${name}, read it again before you edit it\n`);
        return EXIT_OK;
    },
};
