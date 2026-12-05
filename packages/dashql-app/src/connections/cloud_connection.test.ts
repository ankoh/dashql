import { describe, expect, it } from 'vitest';

import { findCloudConnections } from './cloud_connection.js';
import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';

// Which connections can be clouds and which is a local cloud, the core decides (`clouds_among_connection_params` of
// the tests of the core runtime). Whether a connection is a cloud, the runtime says (`cloud` of the connection view).
describe('cloud connection', () => {
    it('are the connections that are clouds, in the order of the connections', () => {
        const c1 = { connectionId: 'c1', cloud: true } as ConnectionState;
        const c2 = { connectionId: 'c2', cloud: false } as ConnectionState;
        const c3 = { connectionId: 'c3', cloud: true } as ConnectionState;
        const connections = new Map([['c1', c1], ['c2', c2], ['c3', c3]]);
        expect(findCloudConnections(connections)).toEqual([c1, c3]);
        expect(findCloudConnections(new Map())).toEqual([]);
    });
});
