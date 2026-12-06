import { describe, expect, it } from 'vitest';

import { IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';
import {
    cloudPublishDone,
    cloudPublishFailed,
    cloudPublishStep,
    cloudPublishWithoutResults,
    startCloudPublish,
    type CloudPublishStatus,
} from './cloud_publish_status.js';
import type { CloudWorkbookVersion } from './cloud_store.js';

function statuses(state: CloudPublishStatus): Record<string, string> {
    return Object.fromEntries(state.steps.map(step => [step.id, `${IndicatorStatus[step.status]}${step.detail == null ? '' : ` ${step.detail}`}`]));
}

const VERSION = { workbookId: 'w', versionId: 'v', version: 4 } as CloudWorkbookVersion;

describe('Publishing a workbook', () => {
    it('follows the export, the scripts, the data tables and the version', () => {
        let state = startCloudPublish('cloud');
        expect(statuses(state)).toEqual({ export: 'Running', scripts: 'None', data: 'None', finish: 'None' });
        state = cloudPublishStep(state, { step: 'scripts' });
        expect(statuses(state)).toEqual({ export: 'Succeeded', scripts: 'Running', data: 'None', finish: 'None' });
        state = cloudPublishStep(state, { step: 'data', sent: 0, total: 3 });
        state = cloudPublishStep(state, { step: 'data', sent: 2, total: 3 });
        expect(statuses(state)).toMatchObject({ scripts: 'Succeeded', data: 'Running 2 of 3' });
        state = cloudPublishStep(state, { step: 'finish' });
        state = cloudPublishDone(state, VERSION);
        expect(state.phase).toBe('published');
        expect(state.version).toBe(VERSION);
        expect(statuses(state)).toEqual({ export: 'Succeeded', scripts: 'Succeeded', data: 'Succeeded 2 of 3', finish: 'Succeeded Version 4' });
    });

    it('skips the data of a workbook without attachments and results', () => {
        let state = cloudPublishStep(startCloudPublish('cloud'), { step: 'scripts' });
        state = cloudPublishStep(state, { step: 'data', sent: 0, total: 0 });
        state = cloudPublishStep(state, { step: 'finish' });
        expect(statuses(state)).toMatchObject({ data: 'Skip None', finish: 'Running' });
    });

    it('starts again without the results that are too large and marks the step that failed', () => {
        let state = cloudPublishStep(startCloudPublish('cloud'), { step: 'scripts' });
        state = cloudPublishStep(state, { step: 'data', sent: 1, total: 5 });
        state = cloudPublishWithoutResults(state);
        expect(state.resultsLeftOut).toBe(true);
        expect(statuses(state)).toEqual({ export: 'Running', scripts: 'None', data: 'None', finish: 'None' });
        // The export of the second attempt keeps the note
        state = cloudPublishStep(state, { step: 'export' });
        expect(state.resultsLeftOut).toBe(true);
        state = cloudPublishStep(state, { step: 'scripts' });
        state = cloudPublishFailed(state, 'offline');
        expect(state.phase).toBe('failed');
        expect(state.error).toBe('offline');
        expect(statuses(state)).toMatchObject({ export: 'Succeeded', scripts: 'Failed' });
    });
});
