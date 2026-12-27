import * as React from 'react';
import { act } from '@akohn/dashql-react/testing/react_act';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, vi } from 'vitest';

import type { ConnectionSaveResult } from './connection_persistence.js';
import { ConnectionHealth } from '@akohn/dashql/platform/connections/connection_state';
import { ConnectionDeleteBar, useCloseOnConnect, type CloseOnConnectProps } from './connection_settings_overlay.js';

const WORKBOOKS_FAILED: ConnectionSaveResult = {
    params: { trino: {} } as ConnectionSaveResult['params'],
    manifest: { status: 'written' },
    workbooks: [{ workbookId: 's1', result: { status: 'failed', error: new Error('disk full') } }] as ConnectionSaveResult['workbooks'],
};

function Probe(props: CloseOnConnectProps): null {
    useCloseOnConnect(props);
    return null;
}

describe('useCloseOnConnect', () => {
    let container: HTMLDivElement;
    let root: Root;
    let onClose: ReturnType<typeof vi.fn<() => void>>;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        onClose = vi.fn<() => void>();
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    function render(overrides: Partial<CloseOnConnectProps>) {
        const props: CloseOnConnectProps = {
            isOpen: true,
            connectionId: 'c1',
            health: ConnectionHealth.NOT_STARTED,
            saving: false,
            saveResult: null,
            onClose,
            ...overrides,
        };
        act(() => root.render(<Probe {...props} />));
    }

    it('closes when a connect comes online', () => {
        render({});
        render({ health: ConnectionHealth.CONNECTING });
        expect(onClose).not.toHaveBeenCalled();
        render({ health: ConnectionHealth.ONLINE });
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('stays open for a connection that is already online', () => {
        render({ health: ConnectionHealth.ONLINE });
        render({ health: ConnectionHealth.ONLINE, saving: true });
        render({ health: ConnectionHealth.ONLINE });
        expect(onClose).not.toHaveBeenCalled();
    });

    it('stays open when the connect fails', () => {
        render({ health: ConnectionHealth.CONNECTING });
        render({ health: ConnectionHealth.FAILED });
        render({ health: ConnectionHealth.ONLINE });
        expect(onClose).not.toHaveBeenCalled();
    });

    it('waits for a save to finish', () => {
        render({ health: ConnectionHealth.CONNECTING });
        render({ health: ConnectionHealth.ONLINE, saving: true });
        expect(onClose).not.toHaveBeenCalled();
        render({ health: ConnectionHealth.ONLINE });
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('stays open while the save bar reports failed workbook copies', () => {
        render({ health: ConnectionHealth.CONNECTING });
        render({ health: ConnectionHealth.ONLINE, saveResult: WORKBOOKS_FAILED });
        expect(onClose).not.toHaveBeenCalled();
    });

    it('ignores a connect of another connection', () => {
        render({ health: ConnectionHealth.CONNECTING });
        render({ connectionId: 'c2', health: ConnectionHealth.ONLINE });
        expect(onClose).not.toHaveBeenCalled();
    });
});

describe('ConnectionDeleteBar', () => {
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

    it.each([
        ['deletes an unused connection', 0, false, 1],
        ['keeps a connection that workbooks use', 2, false, 0],
        ['waits for a save', 0, true, 0],
    ] as const)('%s', (_name, blockingWorkbookCount, disabled, deletions) => {
        const onDelete = vi.fn();
        act(() => root.render(<ConnectionDeleteBar blockingWorkbookCount={blockingWorkbookCount} disabled={disabled} onDelete={onDelete} />));
        act(() => container.querySelector<HTMLButtonElement>('[data-testid="connection-delete"]')!.click());
        expect(onDelete).toHaveBeenCalledTimes(deletions);
        expect(container.textContent!.includes('Used by 2 workbooks')).toBe(blockingWorkbookCount > 0);
    });
});
