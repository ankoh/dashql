// The tools that tell the agent about the workbook: the guide, its scripts and the tables of its connections
import { scriptDisplayName } from '@akohn/dashql/platform/workbook/script_types';

import { countOf } from '../../utils/count.js';
import commands from './agent_commands.generated.json' with { type: 'json' };
import { allowedConnections, connectionLine, EXIT_OK, fail, optionalString, workbookOf, type AgentToolHandler } from './agent_tool.js';

/// `guide`: how to work with the tools. The command line tool answers it itself, with how to pass its arguments.
export const guideTool: AgentToolHandler = {
    name: 'guide',
    describe: () => 'Read the guide',
    run(_host, _call, reply) {
        reply.out(`${commands.guide}\n`);
        return EXIT_OK;
    },
};

/// `scripts`: the workbook, the connections that the agent may use, the scripts with their connections, the attachments
export const scriptsTool: AgentToolHandler = {
    name: 'scripts',
    describe: () => 'List the scripts',
    run(host, call, reply) {
        const { runtime } = host;
        const workbook = workbookOf(runtime, call.workbookId);
        const connections = allowedConnections(host, workbook);
        let out = `Workbook "${workbook.name ?? 'Untitled'}"\n`;
        out += connections.length === 0
            ? 'Connections: DashQL lets you use none, run runs no script. The user can allow them in the prompt.\n'
            : `Connections that you may use:\n${connections.map(connection => `  ${connectionLine(host, connection)}`).join('\n')}\n`;
        out += workbook.scriptOrder.length === 0 ? 'Scripts: none\n' : 'Scripts, in the order of the feed:\n';
        for (const fileName of workbook.scriptOrder) {
            const script = runtime.store.get('script', workbook.scriptRefs[fileName].scriptId);
            const text = script?.scriptSession.getText() ?? '';
            const lines = text.length === 0 ? 0 : text.split('\n').length;
            out += `  ${scriptDisplayName(fileName)}  ${countOf(lines, 'line')}  on ${script?.connectionId ?? '?'}\n`;
        }
        const attachments = workbook.attachments ?? [];
        out += attachments.length === 0
            ? 'Attachments: none\n'
            : `Attachments, scripts on the embedded Hyper read them as :name:\n${attachments.map(attachment => `  :${attachment.name}  ${attachment.columns == null ? '' : attachment.columns.join(', ')}`.trimEnd()).join('\n')}\n`;
        reply.out(out);
        return EXIT_OK;
    },
};

/// The characters of the tables of a connection that `catalog` prints
const MAX_CATALOG_CHARS = 100_000;

/// `catalog`: the tables of the connections that the agent may use, as CREATE TABLE statements
export const catalogTool: AgentToolHandler = {
    name: 'catalog',
    describe: ({ connection }) => typeof connection === 'string' && connection.length > 0 ? `Look up the tables of ${connection}` : 'Look up the tables',
    run(host, call, reply) {
        const { runtime } = host;
        const workbook = workbookOf(runtime, call.workbookId);
        const wanted = optionalString(call.args, 'connection');
        const connections = allowedConnections(host, workbook);
        const shown = wanted == null ? connections : connections.filter(connection => connection.connectionId === wanted || connection.name.toLowerCase() === wanted.toLowerCase());
        if (shown.length === 0) {
            fail(wanted == null
                ? 'DashQL lets you use no connection, the user can allow them in the prompt'
                : `you may use no connection ${wanted}, the connections that you may use are ${connections.map(connection => `${connection.name} (${connection.connectionId})`).join(', ') || 'none'}`);
        }
        const sections = shown.map(connection => {
            const relations = (runtime.catalogRelationsFile(connection.connectionId) ?? '').trim();
            const tables = (relations.match(/^\s*create\s+table\b/gim) ?? []).length;
            const lines = [`-- ${connectionLine(host, connection)}, ${countOf(tables, 'table')}`];
            if (relations.length === 0) lines.push('-- No tables known yet: DashQL learns the catalog of a connection once it is set up and ran a statement');
            else if (relations.length > MAX_CATALOG_CHARS) {
                const end = relations.lastIndexOf('\n', MAX_CATALOG_CHARS);
                lines.push(relations.slice(0, end > 0 ? end : MAX_CATALOG_CHARS), `-- Cut off after ${MAX_CATALOG_CHARS} characters, name the tables in a query of information_schema for the rest`);
            } else lines.push(relations);
            if (connection.embedded === true && (workbook.attachments ?? []).length > 0) {
                lines.push('-- Attachments, scripts on the embedded Hyper read them as :name');
                for (const attachment of workbook.attachments ?? []) lines.push(`--   :${attachment.name}${attachment.columns == null ? '' : `  ${attachment.columns.join(', ')}`}`);
            }
            return lines.join('\n');
        });
        reply.out(`${sections.join('\n\n')}\n`);
        return EXIT_OK;
    },
};
