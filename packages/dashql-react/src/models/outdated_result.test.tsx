import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { ConnectionHealth } from '@akohn/dashql/platform/connections/connection_state';

import { FakeRuntime, fakeRuntime } from '../testing/fake_runtime.js';
import { act } from '../testing/react_act.js';
import { useOutdatedResult, useOutdatedResults, type OutdatedResult } from './outdated_result.js';

// A chain over two connections: the result of `orders.sql` is outdated by an input that its offline connection didn't
// run, `top.sql` reads it on a connection that is online, `other.sql` fits
const script = (scriptKey: number, fileName: string, connectionId: string, outdatedBy: number[]) => ({
    scriptKey, fileName, connectionId, resultOutdated: outdatedBy.length > 0, storedResult: { outdatedBy },
});
const VIEWS = new Map<string, unknown>(Object.entries({
    'workbook:w': { scriptKeys: [1, 2, 3] },
    'workbookDerived:w': {
        inputs: [
            { name: 'min_month', literal: '6', consumers: [{ scriptKey: 1 }] },
            { name: 'limit', literal: '3', consumers: [{ scriptKey: 2 }] },
        ],
    },
    'script:1': script(1, 'orders.sql', 'server', [1]),
    'script:2': script(2, 'top.sql', 'embedded', [1]),
    'script:3': script(3, 'other.sql', 'embedded', []),
    'connection:server': { label: { name: 'Hyper' }, connectionHealth: ConnectionHealth.NOT_STARTED },
    'connection:embedded': { label: { name: 'Hyper' }, connectionHealth: ConnectionHealth.ONLINE },
    'connectionList:root': { connections: [{ connectionId: 'embedded', label: { name: 'Hyper' } }, { connectionId: 'server', label: { name: 'Hyper #2' } }] },
}));

function read<T>(use: () => T): T {
    const runtime = fakeRuntime({}, (kind, id) => VIEWS.get(`${kind}:${String(id)}`) ?? null);
    const values: T[] = [];
    const Probe = () => {
        values.push(use());
        return null;
    };
    const root = createRoot(document.createElement('div'));
    act(() => root.render(<FakeRuntime runtime={runtime}><Probe /></FakeRuntime>));
    act(() => root.unmount());
    return values[0];
}

describe('The outdated results of scripts', () => {
    const orders: OutdatedResult = { connectionName: 'Hyper #2', offline: true, upstream: null, inputs: [{ name: 'min_month', literal: '6' }] };

    it('name the first script that is why, its connection and the inputs that it reads', () => {
        expect(read(() => useOutdatedResult('w', 1, false))).toEqual(orders);
        expect(read(() => useOutdatedResult('w', 2, false))).toEqual({ ...orders, upstream: 'orders.sql' });
        expect(read(() => useOutdatedResults('w'))).toEqual([orders, { ...orders, upstream: 'orders.sql' }]);
    });

    it('are none for a script whose result fits, one that waits for a run and none', () => {
        expect(read(() => useOutdatedResult('w', 3, false))).toBeNull();
        expect(read(() => useOutdatedResult('w', 1, true))).toBeNull();
        expect(read(() => useOutdatedResult('w', null, false))).toBeNull();
    });
});
