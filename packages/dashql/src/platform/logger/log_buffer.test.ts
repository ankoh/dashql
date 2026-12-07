import { describe, expect, it, vi } from 'vitest';

import { LogBuffer, LogLevel } from './log_buffer.js';
import { testLogRecord, TestLogger } from '../testing/test_logger.js';

const traced = (traceId: number, message = `trace ${traceId}`) =>
    testLogRecord({ message, tracing: { traceId, spanId: 1 } });

describe('LogBuffer', () => {
    it('drops records below the minimum level', () => {
        const buffer = new LogBuffer();
        expect(buffer.getMinLogLevel()).toEqual(LogLevel.Info);
        buffer.push(testLogRecord({ level: LogLevel.Debug }));
        expect(buffer.length).toEqual(0);

        const version = buffer.version;
        buffer.setMinLogLevel(LogLevel.Debug);
        buffer.push(testLogRecord({ level: LogLevel.Debug }));
        expect(buffer.length).toEqual(1);
        expect(buffer.version).toBeGreaterThan(version);
    });

    it('reads a record by its position', () => {
        const buffer = new LogBuffer();
        for (let i = 0; i < 3; ++i) buffer.push(testLogRecord({ message: `${i}` }));
        expect(buffer.length).toEqual(3);
        expect([0, 1, 2].map(i => buffer.at(i)?.message)).toEqual(['0', '1', '2']);
        expect(buffer.at(3)).toBeNull();
    });

    it('notifies the observers of every record', () => {
        const buffer = new LogBuffer();
        const observer = vi.fn();
        buffer.subscribe(observer, true);
        expect(observer).toHaveBeenCalledTimes(1);
        buffer.push(testLogRecord());
        expect(observer).toHaveBeenCalledTimes(2);
        expect(buffer.observers.has(observer)).toBe(true);
    });

    it('takes the records of a logger at once and in order, also those that an observer logs', () => {
        const logger = new TestLogger();
        // A record from before the first observer
        logger.info('early', {});
        const seen: (string | undefined)[] = [];
        logger.buffer.subscribe(buffer => {
            const message = buffer.at(buffer.length - 1)?.message;
            seen.push(message);
            if (message === 'first') logger.warn('nested', {});
        });
        logger.error('first', {});
        logger.debug('below the minimum level', {});
        logger.push(testLogRecord({ message: 'second' }));
        expect(seen).toEqual(['first', 'nested', 'second']);
        expect([0, 1, 2, 3, 4].map(i => logger.buffer.at(i)?.message)).toEqual(['early', ...seen, undefined]);
    });

    it('notifies the observers of a trace until they unsubscribe', () => {
        const buffer = new LogBuffer();
        const observer = vi.fn();
        buffer.subscribeTrace(7, observer);
        buffer.push(traced(7));
        buffer.push(traced(8));
        buffer.unsubscribeTrace(7, observer);
        buffer.push(traced(7));
        expect(observer.mock.calls.map(([record]) => record.message)).toEqual(['trace 7']);
        // Unsubscribing an unknown trace is a no-op
        buffer.unsubscribeTrace(9, observer);
    });

    it('collects the records of a trace in order', () => {
        const buffer = new LogBuffer();
        for (const record of [traced(5, 'first'), testLogRecord(), traced(6), traced(5, 'second')]) buffer.push(record);
        expect(buffer.collectTraceLogs(5).map(record => record.message)).toEqual(['first', 'second']);
        expect(buffer.collectTraceLogs(1000)).toEqual([]);
    });
});
