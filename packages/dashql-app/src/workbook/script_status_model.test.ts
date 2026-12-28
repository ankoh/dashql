import { describe, expect, it } from 'vitest';

import * as dashql from '@akohn/dashql';
import { QueryExecutionStatus, type QueryExecutionState } from '@akohn/dashql/platform/query/query_execution_state';
import { ProfileExecutionState } from '@akohn/dashql/platform/query/profile_execution_state';
import { deriveScriptStatus, getQueryStatusText } from './script_status_model.js';
import { IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';

describe('getQueryStatusText', () => {
    it.each([
        [QueryExecutionStatus.REQUESTED, 'Requested query'],
        [QueryExecutionStatus.SENDING, 'Sending query'],
        [QueryExecutionStatus.QUEUED, 'Queued query'],
        [QueryExecutionStatus.RUNNING, 'Executing query'],
        [QueryExecutionStatus.RECEIVED_FIRST_BATCH, 'Executing query, fetching results'],
        [QueryExecutionStatus.RECEIVED_ALL_BATCHES, 'Executing query, received all results'],
        [QueryExecutionStatus.FAILED, 'Statement execution failed'],
        [QueryExecutionStatus.CANCELLED, 'Statement execution was cancelled'],
        [QueryExecutionStatus.SUCCEEDED, 'Statement executed successfully'],
    ])('names status %s', (status, expected) => {
        expect(getQueryStatusText(status)).toBe(expected);
    });

    it('shows the message of a failure with its details', () => {
        const status = deriveScriptStatus({
            queryId: 7,
            status: QueryExecutionStatus.FAILED,
            queryText: 'select * from missing',
            queryMetadata: { title: 'Missing relation' },
            // The details of an error of the runtime are a JSON object
            error: {
                message: 'relation does not exist',
                details: JSON.stringify({ sqlState: '42P01', hint: 'Check the table name' }),
            },
            metrics: null,
            traceId: 42,
        } as unknown as QueryExecutionState);

        expect(status.message).toBe('relation does not exist');
        expect(status.errorDetail).toEqual({
            status: 'failed',
            message: 'relation does not exist',
            queryId: 7,
            traceId: 42,
            query: 'select * from missing',
            metadata: { title: 'Missing relation' },
            details: { sqlState: '42P01', hint: 'Check the table name' },
        });
    });

    it('provides error details even when the connector only supplies a message', () => {
        const status = deriveScriptStatus({
            queryId: 7,
            status: QueryExecutionStatus.FAILED,
            queryText: 'select 1',
            queryMetadata: null,
            error: { message: 'connection lost', details: null },
            metrics: null,
            traceId: 42,
        } as unknown as QueryExecutionState);

        expect(status.errorDetail).toEqual({
            status: 'failed',
            message: 'connection lost',
            queryId: 7,
            traceId: 42,
            query: 'select 1',
        });
    });
});

describe('deriveScriptStatus', () => {
    const query = (fields: object) => ({ queryId: 1, error: null, traceId: 5, ...fields }) as never;

    it('shows running, succeeded, cached and idle entries', () => {
        expect(deriveScriptStatus(query({ status: QueryExecutionStatus.RUNNING }))).toEqual({
            indicator: IndicatorStatus.Running, message: 'Executing query', errorDetail: null,
        });
        expect(deriveScriptStatus(query({ status: QueryExecutionStatus.SUCCEEDED }))).toMatchObject({ indicator: IndicatorStatus.Succeeded, message: 'Statement executed successfully' });
        expect(deriveScriptStatus(query({ status: QueryExecutionStatus.SUCCEEDED, fromStoredResult: true }))).toMatchObject({ message: 'Result read from its stored file' });
        expect(deriveScriptStatus(null)).toEqual({ indicator: IndicatorStatus.None, message: 'Not run yet', errorDetail: null });
    });

    it('adds the phase, progress and throughput of structured progress to a running query', () => {
        const profile = dashql.buffers.profile;
        const stats = new profile.ProfileStatsT(
            profile.ProfileStatsField.TUPLES_IN | profile.ProfileStatsField.WORK_DONE | profile.ProfileStatsField.WORK_TOTAL,
            0n, 0n, 2_400_000n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 21n, 50n,
        );
        const execution = new ProfileExecutionState({ status: profile.ProfileExecutionStatus.RUNNING, stats }, [], [], [], []);
        // The progress of a query comes from the executor, next to its view
        const running = (phase: string) => ({
            queryId: 8,
            status: QueryExecutionStatus.RUNNING,
            progress: { phase, executionTimeMs: 2000, profileProgress: { execution } },
        }) as unknown as QueryExecutionState;
        expect(deriveScriptStatus(running('RUNNING')).message).toBe('Executing query · 42% · 1.2M rows/s');
        expect(deriveScriptStatus(running('FINISHING')).message).toBe('Executing query · Finishing · 42% · 1.2M rows/s');
    });
});

