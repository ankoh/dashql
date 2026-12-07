import * as React from 'react';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkbookViewSwitch } from './workbook_view_switch.js';
import { WorkbookViewMode } from '../workbook_view_mode.js';
import { WorkbookReadOnlyContext } from '../workbook_read_only.js';

describe('WorkbookViewSwitch', () => {
    let root: ReturnType<typeof createTestRoot> | null = null;
    afterEach(() => {
        root?.unmount();
        root = null;
    });

    it('shows the bookmark of a read-only workbook disabled', () => {
        root = createTestRoot();
        const render = (activeView: WorkbookViewMode) => root!.render(
            <WorkbookReadOnlyContext.Provider value={true}>
                <WorkbookViewSwitch activeView={activeView} onShowView={vi.fn()} defaultView={WorkbookViewMode.Dashboard}
                    onSetDefaultView={vi.fn()} arrowKeys={false} />
            </WorkbookReadOnlyContext.Provider>);
        const bookmark = () => root!.container.querySelector<HTMLButtonElement>('[data-testid="workbook-view-default"]')!;
        // The bookmark tells the view that the workbook opens in, without a way to change it
        render(WorkbookViewMode.Dashboard);
        expect(bookmark().disabled).toBe(true);
        expect(bookmark().getAttribute('aria-pressed')).toBe('true');
        render(WorkbookViewMode.Feed);
        expect(bookmark().disabled).toBe(true);
        expect(bookmark().getAttribute('aria-pressed')).toBe('false');
    });

    it('has no bookmark without a way to set the default view', () => {
        root = createTestRoot();
        root.render(<WorkbookViewSwitch activeView={WorkbookViewMode.Feed} onShowView={vi.fn()}
            defaultView={WorkbookViewMode.Feed} arrowKeys={false} />);
        expect(root.container.querySelector('[data-testid="workbook-view-default"]')).toBeNull();
    });
});
