import commands from './agent_commands.generated.json' with { type: 'json' };

/// A tool of the agent, a `dashql` command as its usage tells the agent
export interface AgentTool {
    name: string;
    args: string;
    does: string;
}

/// The tools of the agent: the commands of packages/dashql-cli/src/commands.rs, without the usage itself
export const AGENT_TOOLS: readonly AgentTool[] = commands.filter(command => command.name !== 'help');
