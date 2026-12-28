import type { AgentFollowTarget } from '../agent/agent_conversation.js';

/// The script that the page of a workbook scrolls to: its card with the text or the results in view, or for a script
/// that the prompt appended the end of the scripts. The view that shows scrolls once it has the script. A new object
/// shows the script again.
export interface ShownScript {
    scriptKey: number;
    align: AgentFollowTarget | 'end';
}
