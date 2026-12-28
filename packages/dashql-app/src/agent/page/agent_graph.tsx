import * as React from 'react';
import * as graphStyles from '@akohn/dashql-react/components/graph.module.css';
import * as styles from './agent_graph.module.css';
import symbols from '@akohn/dashql-svg-symbols';

import { GraphPort } from '@akohn/dashql-react/components/graph_port';
import { useObservedSize } from '@akohn/dashql-react/components/size_observer';

import { Wobble, WobbleMode } from '../wobble.js';
import { layoutAgentGraph, type AgentGraphBox, type AgentGraphToolBox } from './agent_graph_layout.js';
import type { AgentCommand } from '../tools/agent_tools.js';
import { useCardDetails } from './use_card_details.js';

/// A way to reach a language model, a box left of Wobble
export interface AgentModel {
    id: string;
    name: string;
    icon: string;
    /// Can the agent use it in this app? A box that it can't use is disabled.
    enabled: boolean;
    /// What it offers, e.g. the harnesses of the machine
    rows: { id: string; label: string; available: boolean }[];
}

interface AgentGraphProps {
    models: readonly AgentModel[];
    tools: readonly AgentCommand[];
}

function placed(box: AgentGraphBox): React.CSSProperties {
    return { left: box.x, top: box.y, width: box.width, height: box.height };
}

const CardIcon = (props: { icon: string }) => (
    <svg className={styles.icon} width="16px" height="16px" aria-hidden="true">
        <use xlinkHref={`${symbols}#${props.icon}`} />
    </svg>
);

/// The card of a tool that shows its details, at most one of the graph
interface OpenCard {
    /// The name of the tool
    id: string;
    /// Does it stay open without the pointer? A click pins it.
    pinned: boolean;
}

interface ToolCardProps {
    box: AgentGraphToolBox;
    tool: AgentCommand;
    openCard: OpenCard | null;
    setOpenCard: (update: (card: OpenCard | null) => OpenCard | null) => void;
    /// The details of all cards by the name of the tool, the graph measures them
    details: React.RefObject<Map<string, HTMLElement>>;
}

/// A card of a single line that shows its details while the pointer is on it. A click keeps it open until another card
/// opens or a click on the stage closes it.
const ToolCard = ({ tool, box, openCard, setOpenCard, details }: ToolCardProps) => {
    const id = tool.name;
    const detailsRef = React.useCallback((element: HTMLSpanElement | null) => {
        if (element == null) details.current.delete(id);
        else details.current.set(id, element);
    }, [details, id]);
    return (
        // The areas of two neighbors touch (agent_graph.module.css): the pointer leaves one card and enters the next in
        // one event, the graph is laid out once. A tap enters and leaves too, a touch screen opens with the click only.
        <li
            className={styles.card}
            style={placed(box)}
            onPointerEnter={event => {
                if (event.pointerType !== 'touch') setOpenCard(card => card?.id === id ? card : { id, pinned: false });
            }}
            onPointerLeave={event => {
                if (event.pointerType !== 'touch') setOpenCard(card => card?.id === id && !card.pinned ? null : card);
            }}
            data-agent-tool={tool.name}
        >
            <button
                type="button"
                className={styles.expandable}
                aria-expanded={openCard?.id === id}
                onClick={event => {
                    event.stopPropagation();
                    setOpenCard(() => ({ id, pinned: true }));
                }}
            >
                <span className={styles.line}>
                    <CardIcon icon="tools_16" />
                    <span className={styles.name} data-mono>
                        <span className={styles.program}>dashql </span>{tool.name}
                    </span>
                </span>
                {/* The details wrap for the width of the open card */}
                <span ref={detailsRef} className={styles.details} style={{ width: box.expandedWidth - 2 }}>
                    {tool.args !== '' && <span className={styles.args}>{tool.args}</span>}
                    {tool.does}
                </span>
            </button>
        </li>
    );
};

/// The agent as a graph in the style of the dataflow: the models flow into Wobble, Wobble reaches for the tools
export function AgentGraph({ models, tools }: AgentGraphProps): React.ReactElement {
    const pageRef = React.useRef<HTMLDivElement>(null);
    const size = useObservedSize(pageRef);
    const [openCard, setOpenCard] = React.useState<OpenCard | null>(null);
    const detailElements = React.useRef(new Map<string, HTMLElement>());
    const details = useCardDetails(openCard?.id ?? null, detailElements, size);
    const layout = React.useMemo(
        () => size == null ? null : layoutAgentGraph(
            size,
            models.map(model => ({ rows: model.rows.length })),
            tools.map(tool => ({ details: details.get(tool.name) })),
        ),
        [size, models, tools, details],
    );
    return (
        <div ref={pageRef} className={styles.page}>
            {layout != null && (
                <div className={styles.graph} style={{ width: layout.width, height: layout.height }}
                    onClick={() => setOpenCard(null)} data-agent-stage>
                    <svg className={styles.edges} width={layout.width} height={layout.height} aria-hidden="true">
                        {layout.models.map((box, i) => (
                            <path
                                key={models[i].id}
                                className={models[i].enabled ? graphStyles.edge : graphStyles.crossEdge}
                                style={models[i].enabled ? { strokeWidth: 2 } : undefined}
                                d={box.edge}
                                data-disabled={!models[i].enabled || undefined}
                            />
                        ))}
                        <path className={graphStyles.edge} style={{ strokeWidth: 2 }} d={layout.toolEdges} />
                    </svg>
                    <ul className={styles.list} aria-label="Models">
                        {layout.models.map((box, i) => {
                            const model = models[i];
                            return (
                                <li key={model.id} className={styles.model} style={placed(box)} aria-disabled={!model.enabled} data-agent-model={model.id}>
                                    <div className={styles.header}>
                                        <CardIcon icon={model.icon} />
                                        <span className={styles.name}>{model.name}</span>
                                    </div>
                                    {model.rows.length > 0 && (
                                        <ul className={styles.rows}>
                                            {model.rows.map(row => (
                                                <li key={row.id} className={styles.row} data-available={row.available || undefined}>
                                                    <span className={styles.row_dot} aria-hidden="true" />
                                                    <span className={styles.row_label}>{row.label}</span>
                                                    {model.enabled && !row.available && <span className={styles.row_detail}>not found</span>}
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                    <div className={styles.wobble} style={placed(layout.wobble)}>
                        <Wobble width="100%" height="100%" label="Wobble, the agent" mode={WobbleMode.Face} gaze={{ pointer: true }} />
                    </div>
                    <ul className={styles.list} aria-label="Tools">
                        {layout.tools.map((box, i) => (
                            <ToolCard key={tools[i].name} tool={tools[i]} box={box}
                                openCard={openCard} setOpenCard={setOpenCard} details={detailElements} />
                        ))}
                    </ul>
                    {/* The ports sit on the borders of the cards, above them */}
                    <svg className={styles.edges} width={layout.width} height={layout.height} aria-hidden="true">
                        {layout.models.map((box, i) => (
                            <g key={models[i].id} data-disabled={!models[i].enabled || undefined}><GraphPort {...box.port} /></g>
                        ))}
                        {layout.tools.map((box, i) => <GraphPort key={tools[i].name} {...box.port} />)}
                    </svg>
                </div>
            )}
        </div>
    );
}
