import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RuntimeContextProvider } from '@akohn/dashql-react/hooks';
import type { ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';
import { createTestRuntime, type TestRuntime } from '@akohn/dashql/runtime/testing/test_runtime';
import { WorkbookInputStrip } from './workbook_input_strip.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const EMBEDDED = { hyper: { endpoint: '', protocol: 'WASM' } } as ConnectionParams;
const TEXT = `/**
 * @param :min = 3
 * @param :region = 'EU'
 * @param :since = date '2026-11-01'
 */
select * from orders where amount > :min and region = :region and day > :since`;

describe('WorkbookInputStrip', () => {
    let runtime: TestRuntime;
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(async () => {
        runtime = await createTestRuntime();
        await runtime.addConnection({ connectionId: 'database', params: EMBEDDED });
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });
    afterEach(async () => {
        act(() => root.unmount());
        container.remove();
        await runtime.destroy();
    });

    it('puts the time inputs first in one row', async () => {
        const workbook = runtime.addWorkbook('database', [['orders.sql', TEXT]]);
        act(() => root.render(
            <RuntimeContextProvider value={runtime}>
                <WorkbookInputStrip
                    workbookId={workbook.workbookId}
                    modifyWorkbookScripts={action => runtime.dispatch({ workbook: workbook.workbookId }, action)}
                />
            </RuntimeContextProvider>,
        ));
        const row = () => container.querySelector<HTMLElement>('[data-testid="workbook-input-strip"] [role="group"]');
        await vi.waitFor(() => expect(row()).not.toBeNull());
        const names = [...row()!.children].map(child => child.getAttribute('data-workbook-input'));
        expect(names).toEqual(['since', 'min', 'region']);
        // The time input opens its presets, the others edit their value in place
        expect(row()!.children[0].tagName).toBe('BUTTON');
        expect(row()!.querySelector<HTMLInputElement>('input[aria-label="Value of :min"]')!.value).toBe('3');
    });
});
