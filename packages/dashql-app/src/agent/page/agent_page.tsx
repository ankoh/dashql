import * as React from 'react';
import * as styles from './agent_page.module.css';

import { WorkbookAreaHeader } from '../../workbook/workbook_area_header.js';
import { useAgentControls } from '../agent_provider.js';
import { AGENT_HARNESSES } from '../agent_session.js';
import { AgentGraph, type AgentModel } from './agent_graph.js';
import { AGENT_TOOLS } from '../tools/agent_tools.js';

/// The models of the agent: the harnesses of the machine, which only the desktop app runs, and the LLM gateway for the
/// browser and the phone. The gateway has no setup yet.
export function agentModels(native: { available: boolean; harnesses: readonly { id: string; available: boolean }[] }): AgentModel[] {
    return [
        {
            id: 'native',
            name: 'Native harness',
            icon: 'device_desktop_24',
            enabled: native.available,
            rows: AGENT_HARNESSES.map(({ id, label }) => ({
                id, label, available: native.harnesses.some(harness => harness.id === id && harness.available),
            })),
        },
        {
            id: 'gateway',
            name: 'LLM gateway',
            icon: 'globe_24',
            enabled: true,
            rows: [],
            details: 'Reaches a language model from the browser and the phone. It has no setup yet.',
        },
    ];
}

/// The page of the agent: Wobble between the models that it thinks with and the tools that it works with
export const AgentPage: React.FC<{ workbookId: string }> = ({ workbookId }) => {
    const controls = useAgentControls();
    const available = controls?.available ?? false;
    const harnesses = controls?.harnesses;
    const models = React.useMemo(() => agentModels({ available, harnesses: harnesses ?? [] }), [available, harnesses]);
    return (
        <div className={styles.page}>
            <WorkbookAreaHeader title="Agent" workbookId={workbookId} />
            <AgentGraph models={models} tools={AGENT_TOOLS} />
        </div>
    );
};
