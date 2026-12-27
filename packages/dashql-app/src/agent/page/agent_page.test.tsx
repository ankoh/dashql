import { afterEach, describe, expect, it } from 'vitest';
import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';

import { AgentGraph } from './agent_graph.js';
import { agentModels } from './agent_page.js';
import { AGENT_TOOLS } from '../tools/agent_tools.js';

describe('the page of the agent', () => {
    let root: ReturnType<typeof createTestRoot> | null = null;
    afterEach(() => {
        root?.unmount();
        root = null;
    });

    async function render(native: Parameters<typeof agentModels>[0]) {
        root = createTestRoot();
        const { container } = root;
        root.render(<div style={{ width: 1000, height: 800 }}><AgentGraph models={agentModels(native)} tools={AGENT_TOOLS} /></div>);
        await waitForRender(() => expect(container.querySelector('[data-agent-model="native"]')).not.toBeNull());
        return (id: string) => container.querySelector(`[data-agent-model="${id}"]`)!;
    }

    it('disables the native harness without the bridge and offers the gateway', async () => {
        const model = await render({ available: false, harnesses: [] });
        expect(model('native').getAttribute('aria-disabled')).toBe('true');
        expect(model('gateway').getAttribute('aria-disabled')).toBe('false');
        expect([...root!.container.querySelectorAll('[data-agent-tool]')].map(tool => tool.getAttribute('data-agent-tool')))
            .toEqual(AGENT_TOOLS.map(tool => tool.name));
        expect(root!.container.querySelector('[data-agent-tool="guide"]')!.textContent).toContain('dashql guide');
    });

    it('shows the details of one card at a time', async () => {
        const model = await render({ available: false, harnesses: [] });
        const { container } = root!;
        const buttonOf = (card: Element) => card.querySelector('button')!;
        const run = buttonOf(container.querySelector('[data-agent-tool="run"]')!);
        const gateway = buttonOf(model('gateway'));
        const enter = (button: Element, pointerType: string) => act(async () => {
            button.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType }));
        });
        const leave = (button: Element) => act(async () => {
            button.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
        });
        const expanded = () => [run, gateway].map(button => button.getAttribute('aria-expanded'));
        const heights = () => [run, gateway].map(button => button.getBoundingClientRect().height);
        const closed = heights();
        expect(expanded()).toEqual(['false', 'false']);

        // The pointer opens a card while it is on it
        await enter(run, 'mouse');
        await waitForRender(() => expect(expanded()).toEqual(['true', 'false']));
        await waitForRender(() => expect(heights()[0]).toBeGreaterThan(closed[0]));
        await leave(run);
        await waitForRender(() => expect(expanded()).toEqual(['false', 'false']));

        // A click keeps it open
        await act(async () => run.click());
        await leave(run);
        await waitForRender(() => expect(expanded()).toEqual(['true', 'false']));

        // Another card closes it
        await act(async () => gateway.click());
        expect(expanded()).toEqual(['false', 'true']);
        await waitForRender(() => {
            expect(heights()[0]).toBe(closed[0]);
            expect(heights()[1]).toBeGreaterThan(closed[1]);
        });
        // A tap enters as well, only its click opens
        await enter(run, 'touch');
        await waitForRender(() => expect(expanded()).toEqual(['false', 'true']));

        // A click on the stage closes it
        await act(async () => container.querySelector<HTMLElement>('[data-agent-stage]')!.click());
        expect(expanded()).toEqual(['false', 'false']);
        await waitForRender(() => expect(heights()).toEqual(closed));
        expect(model('native').querySelector('button')).toBeNull();
    });

    it('shows the harnesses that the machine has in the desktop app', async () => {
        const model = await render({ available: true, harnesses: [{ id: 'claude', available: true }, { id: 'codex', available: false }] });
        expect(model('native').getAttribute('aria-disabled')).toBe('false');
        expect([...model('native').querySelectorAll('li')].map(row => row.textContent)).toEqual(['Claude Code', 'Codexnot found', 'opencodenot found']);
    });
});
