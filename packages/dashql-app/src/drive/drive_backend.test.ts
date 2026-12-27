import { describe, expect, it } from 'vitest';

import { DRIVE_QUERY_PARAMETER, driveFileLink, parseDriveParameter } from './drive_backend.js';

describe('links to files in a drive', () => {
    it('name the drive and the file', () => {
        const file = { provider: 'google', fileId: '1a_B-c:d' };
        const link = new URL(driveFileLink('https://dashql.app', file));
        expect(link.origin).toBe('https://dashql.app');
        expect(parseDriveParameter(link.searchParams.get(DRIVE_QUERY_PARAMETER)!)).toEqual(file);
    });
    it.each(['', 'google', 'google:', ':file'])('refuse "%s"', value => {
        expect(parseDriveParameter(value)).toBeNull();
    });
});
