// The tools of the agent, answered by the page on the workbook that it shows (docs/design/agent_integration.md). A harness
// of the desktop app calls them as commands of `dashql`, the main process passes every call to the page.
import { stringifyError } from '@akohn/dashql/platform/logger/logger';

import type { AgentConversationEvent } from '../agent_conversation_state.js';
import commands from './agent_commands.generated.json' with { type: 'json' };
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, ToolError, type AgentCall, type AgentReplyStream, type AgentTool, type AgentToolPage } from './agent_tool.js';
import { runTool } from './run_tool.js';
import { scriptEditTool, scriptFormatTool, scriptLintTool, scriptMoveTool, scriptReadTool } from './script_tools.js';
import { visEditTool, visReadTool, visRenderTool } from './vis_tools.js';
import { catalogTool, scriptsTool } from './workbook_tools.js';

const LOG_CTX = 'agent_tools';

/// A command of `dashql` as packages/dashql-cli/src/commands.rs tells it to the agent
export interface AgentCommand {
    name: string;
    /// The arguments, as the usage of the command line shows them
    args: string;
    /// What it does, one line
    does: string;
}

/// The commands of `dashql`, in the order of the usage
export const AGENT_COMMANDS: readonly AgentCommand[] = commands;

/// The tools that answer the commands. `guide` has none, `dashql` answers it itself.
export const AGENT_TOOLS: readonly AgentTool[] = [
    catalogTool, scriptsTool,
    scriptReadTool, scriptEditTool, scriptMoveTool, scriptLintTool, scriptFormatTool,
    visReadTool, visEditTool, visRenderTool,
    runTool,
];

/// Answer a call of the agent: the text goes to `reply`, resolves with the exit code. A tool that fails says why on
/// stderr.
export async function runAgentTool(page: AgentToolPage, call: AgentCall, reply: AgentReplyStream, signal: AbortSignal): Promise<number> {
    try {
        const tool = AGENT_TOOLS.find(tool => tool.name === call.command);
        if (tool == null) throw new ToolError(EXIT_USAGE, `DashQL knows no command ${call.command}, update the app`);
        return await tool.run(page, call, reply, signal);
    } catch (error) {
        if (error instanceof ToolError) {
            reply.err(`error: ${error.message}\n`);
            return error.code;
        }
        page.logger.error('A tool of the agent failed', { command: call.command, error: stringifyError(error) }, LOG_CTX);
        reply.err(`error: ${error instanceof Error ? error.message : stringifyError(error)}\n`);
        return EXIT_FAILED;
    }
}

/// Answer a call as a step of the turn: `onEvent` gets its start and its end for the conversation of the workbook
export async function runAgentStep(
    page: AgentToolPage, call: AgentCall, toolUseId: string, reply: AgentReplyStream, signal: AbortSignal,
    onEvent: (event: AgentConversationEvent) => void,
): Promise<number> {
    const tool = AGENT_TOOLS.find(tool => tool.name === call.command);
    const step = { status: tool?.describe(call.args) ?? `dashql ${call.command}`, toolUseId };
    onEvent({ event: 'PreToolUse', ...step });
    page.logger.info('The agent calls a tool', { workbookId: call.workbookId, command: call.command }, LOG_CTX);
    let error = '';
    const exit = await runAgentTool(page, call, {
        out: reply.out,
        err: text => {
            error += text;
            reply.err(text);
        },
    }, signal);
    const failure = error.trim().split('\n')[0]?.replace(/^error: /, '') || 'failed';
    onEvent({ event: 'PostToolUse', ...step, ...(exit !== EXIT_OK ? { error: failure } : {}) });
    return exit;
}
