import * as React from 'react';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkbookViewSwitch } from './workbook_view_switch.js';
import { WorkbookViewMode } from '../workbook_view_mode.js';

describe('WorkbookViewSwitch', () => {
    let root: ReturnType<typeof createTestRoot> | null = null;
    afterEach(() => {
        root?.unmount();
        root = null;
    });

    it('has no bookmark without a way to set the default view', () => {
        root = createTestRoot();
        root.render(<WorkbookViewSwitch activeView={WorkbookViewMode.Feed} onShowView={vi.fn()}
            defaultView={WorkbookViewMode.Feed} arrowKeys={false} />);
        expect(root.container.querySelector('[data-testid="workbook-view-default"]')).toBeNull();
    });
});
