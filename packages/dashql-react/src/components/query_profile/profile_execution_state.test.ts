import * as dashql from '@akohn/dashql';
import { describe, expect, it } from 'vitest';
import * as flatbuffers from 'flatbuffers';
import { ProfileExecutionState } from '@akohn/dashql/platform/query/profile_execution_state';

const view = dashql.buffers.profile;
const { RUNNING, SUCCEEDED } = view.ProfileExecutionStatus;

/// Pack plan events
function planEvents(...events: InstanceType<typeof view.ProfileUpdateEventT>[]) {
    const builder = new flatbuffers.Builder();
    builder.finish(new view.QueryProfileEventsT(0, events).pack(builder));
    return view.QueryProfileEvents.getRootAsQueryProfileEvents(new flatbuffers.ByteBuffer(builder.asUint8Array()));
}
const update = (entity: number, index: number, status: number, tuplesOut: bigint | null = null) => new view.ProfileUpdateEventT(
    0n, entity, index, status,
    new view.ProfileStatsT(tuplesOut == null ? 0 : view.ProfileStatsField.TUPLES_OUT, 0n, 0n, 0n, tuplesOut ?? 0n),
);
const operatorUpdate = (id: number, status: number, tuplesOut: bigint | null = null) => update(view.ProfileEntity.OPERATOR, id, status, tuplesOut);

describe('ProfileExecutionState', () => {
    it('folds events into a new state', () => {
        const state = ProfileExecutionState.EMPTY.withEvents(planEvents(operatorUpdate(0, RUNNING, 5n), operatorUpdate(1, RUNNING)));
        expect(ProfileExecutionState.EMPTY.operators).toHaveLength(0);
        expect(state.operators[0]?.status).toEqual(RUNNING);
        const next = state.withEvents(planEvents(operatorUpdate(0, SUCCEEDED, 7n)));
        expect(next).not.toBe(state);
        expect(next.operators[0]?.stats.tuplesOut).toEqual(7n);
        expect(state.withEvents(planEvents())).toBe(state);
    });

    it('takes the rows of an edge from the slot of the child, else from the child operator', () => {
        const state = ProfileExecutionState.EMPTY.withEvents(planEvents(
            update(view.ProfileEntity.SLOT, 0, RUNNING, 3n),
            operatorUpdate(0, RUNNING, 9n),
            operatorUpdate(1, RUNNING),
        ));
        expect(state.edgeRows(0, 0)).toEqual(3n);
        expect(state.edgeRows(0xFFFFFFFF, 0)).toEqual(9n);
        expect(state.edgeRows(1, 0)).toEqual(9n);
        // Not reported is unknown, not 0
        expect(state.edgeRows(0xFFFFFFFF, 1)).toBeNull();
    });
});
