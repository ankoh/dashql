import type { LogRecord } from '../logger/log_buffer.js';
import { LogLevel } from '../logger/log_buffer.js';
import { BufferLogger } from '../logger/logger.js';

/// A log record for tests, an info message unless overridden
export function testLogRecord(fields: Partial<LogRecord> = {}): LogRecord {
    return {
        timestamp: 0,
        level: LogLevel.Info,
        target: 'test',
        message: 'test message',
        context: null,
        tracing: null,
        keyValues: {},
        ...fields,
    };
}

/// The logger of the tests
export class TestLogger extends BufferLogger { }
