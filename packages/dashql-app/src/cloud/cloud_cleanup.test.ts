import { describe, expect, it } from 'vitest';

import { describeCloudCleanup } from './cloud_cleanup.js';

describe('describeCloudCleanup', () => {
    it('describes what a cleanup did', () => {
        const key = { workbookId: 'w', versionId: 'v' };
        expect(describeCloudCleanup({ versions: [], workbooks: [], folders: [], rerooted: [] })).toBe('Nothing to remove');
        expect(describeCloudCleanup({ versions: [key, key], workbooks: ['w'], folders: [], rerooted: [] })).toBe('Removed 1 workbook and 2 versions');
        expect(describeCloudCleanup({ versions: [key], workbooks: ['w', 'x'], folders: ['f'], rerooted: ['g'] }))
            .toBe('Removed 2 workbooks, 1 folder and 1 version, moved 1 folder of a loop to the top');
        expect(describeCloudCleanup({ versions: [], workbooks: [], folders: [], rerooted: ['g', 'h'] })).toBe('Moved 2 folders of a loop to the top');
    });
});
