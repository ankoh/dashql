import { vi } from 'vitest';

import type { ConnectionActions } from './connection_action_menu.js';

/// The commands on the connections of a test, as spies. No workbook uses a connection, there is
/// nothing to merge and nothing that replaces a connection, unless the test says otherwise.
export function testConnectionActions(overrides: Partial<ConnectionActions> = {}): ConnectionActions {
    return {
        describeUsage: vi.fn(() => ({ workbookCount: 0, blockingWorkbookCount: 0, fallback: false })),
        rename: vi.fn(),
        delete: vi.fn(),
        mergeCandidateCount: vi.fn(() => 0),
        merge: vi.fn(),
        replaceBlocker: vi.fn(() => null),
        replaceCandidates: vi.fn(() => ({ sameConnector: [], otherConnectors: [] })),
        replace: vi.fn(),
        ...overrides,
    };
}
