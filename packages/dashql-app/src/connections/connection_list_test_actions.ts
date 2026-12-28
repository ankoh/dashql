import { vi } from 'vitest';

import type { ConnectionListActions } from './connection_list.js';

/// The commands on the connections of a test of the connection list, as spies. No workbook uses a connection, there is
/// nothing to merge and nothing that replaces a connection, unless the test says otherwise.
export function testConnectionListActions(overrides: Partial<ConnectionListActions> = {}): ConnectionListActions {
    return {
        describeUsage: vi.fn(() => ({ workbookCount: 0, blockingWorkbookCount: 0, fallback: false })),
        openSettings: vi.fn(),
        rename: vi.fn(),
        refreshCatalog: vi.fn(),
        delete: vi.fn(),
        mergeCandidateCount: vi.fn(() => 0),
        merge: vi.fn(),
        replaceBlocker: vi.fn(() => null),
        replaceCandidates: vi.fn(() => ({ sameConnector: [], otherConnectors: [] })),
        replace: vi.fn(),
        ...overrides,
    };
}
