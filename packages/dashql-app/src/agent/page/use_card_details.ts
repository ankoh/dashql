import * as React from 'react';

import type { AgentGraphDetails } from './agent_graph_layout.js';

/// How long a card takes to open or close
const OPEN_MS = 160;

/// The details of the cards by the id of the card, how far they are open. A change of the open card moves all of them
/// there in one motion, the graph is laid out with them in every frame, so the edges follow the cards. Without motion
/// when the user prefers less.
export function useCardDetails(
    openCard: string | null, elements: React.RefObject<Map<string, HTMLElement>>, size: unknown,
): ReadonlyMap<string, AgentGraphDetails> {
    const [details, setDetails] = React.useState<ReadonlyMap<string, AgentGraphDetails>>(() => new Map());
    const shown = React.useRef(details);
    React.useLayoutEffect(() => {
        const from = shown.current;
        // The details wrap for the width of the open card at any time, their height doesn't change with the motion
        const heights = new Map([...elements.current].map(([id, element]) => [id, element.offsetHeight]));
        const show = (progress: number) => {
            const next = new Map<string, AgentGraphDetails>();
            for (const [id, height] of heights) {
                const start = from.get(id)?.open ?? 0;
                const open = start + ((id === openCard ? 1 : 0) - start) * progress;
                if (open > 0) next.set(id, { open, height });
            }
            shown.current = next;
            setDetails(next);
        };
        const moves = openCard != null || from.size > 0;
        if (!moves) return;
        if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            show(1);
            return;
        }
        const start = performance.now();
        let frame = requestAnimationFrame(function step(now) {
            const t = Math.min(1, Math.max(0, now - start) / OPEN_MS);
            show(1 - (1 - t) ** 3);
            if (t < 1) frame = requestAnimationFrame(step);
        });
        return () => cancelAnimationFrame(frame);
    }, [openCard, elements, size]);
    return details;
}
