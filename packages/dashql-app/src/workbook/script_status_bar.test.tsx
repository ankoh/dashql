import * as React from 'react';

import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ScriptStatusBar, type ScriptStatusBarDependencies } from './script_status_bar.js';
import { IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const dependencies: ScriptStatusBarDependencies = {
    AnchoredOverlay: props => (
        <>
            {props.renderAnchor?.({
                'aria-expanded': props.open,
                'aria-haspopup': 'true',
                onClick: props.open ? () => props.onClose?.('anchor-click') : () => props.onOpen?.('anchor-click'),
            })}
            {props.open ? props.children : null}
        </>
    ),
};

describe('ScriptStatusBar', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('colors the indicator by status instead of inheriting the neutral bar color', () => {
        const renderIndicatorFill = (indicator: IndicatorStatus) => {
            act(() => root.render(
                <ScriptStatusBar status={{ indicator, message: 'status', errorDetail: null }} dependencies={dependencies} />,
            ));
            return container.querySelector('svg')!.style.color;
        };
        const succeeded = renderIndicatorFill(IndicatorStatus.Succeeded);
        const failed = renderIndicatorFill(IndicatorStatus.Failed);
        expect(succeeded).not.toBe('currentColor');
        expect(failed).not.toBe('currentColor');
        expect(succeeded).not.toBe(failed);
    });

    it('shows all known query error details in an anchored dialog', () => {
        act(() => root.render(
            <ScriptStatusBar status={{
                indicator: IndicatorStatus.Failed,
                message: 'relation does not exist',
                errorDetail: {
                    message: 'relation does not exist',
                    queryId: 7,
                    details: { sqlState: '42P01' },
                },
            }} dependencies={dependencies} />,
        ));

        const trigger = container.querySelector<HTMLButtonElement>('[data-testid="error-details-toggle"]')!;
        expect(trigger).not.toBeNull();
        expect(trigger.getAttribute('aria-expanded')).toBe('false');

        act(() => trigger.click());

        const dialog = container.querySelector('[data-testid="error-details"]');
        expect(dialog).not.toBeNull();
        expect(dialog!.textContent).toContain('relation does not exist');
        expect(dialog!.textContent).toContain('42P01');
        expect(trigger.getAttribute('aria-expanded')).toBe('true');

        const closeButton = dialog!.querySelector<HTMLButtonElement>('[data-testid="error-details-close"]');
        expect(closeButton).not.toBeNull();

        act(() => closeButton!.click());

        expect(container.querySelector('[data-testid="error-details"]')).toBeNull();
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
    });

    it('does not show the error detail button for non-error statuses', () => {
        act(() => root.render(
            <ScriptStatusBar status={{
                indicator: IndicatorStatus.Running,
                message: 'Statement executed successfully',
                errorDetail: null,
            }} dependencies={dependencies} />,
        ));

        expect(container.querySelector('[data-testid="error-details-toggle"]')).toBeNull();
    });
});
