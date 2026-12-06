import * as React from 'react';

import { IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import type { CloudPublishProgress, CloudWorkbookVersion } from './cloud_store.js';

// The publishes of the workbooks in this session with their steps: the publish overlay shows them, the bar of Wobble
// tells whether a publish runs and how it ended. See docs/design/cloud.md.

/// The steps in order: the export of the workbook, then the steps of the cloud store
export const CLOUD_PUBLISH_STEPS = ['export', 'scripts', 'data', 'finish'] as const;
export type CloudPublishStepId = typeof CLOUD_PUBLISH_STEPS[number];

export interface CloudPublishStep {
    id: CloudPublishStepId;
    status: IndicatorStatus;
    /// A short detail, e.g. a count
    detail: string | null;
}

/// The latest publish of a workbook to a cloud
export interface CloudPublishStatus {
    phase: 'publishing' | 'published' | 'failed';
    /// Why the publish failed
    error: string | null;
    /// The cloud that the workbook is published to
    cloudId: string;
    steps: CloudPublishStep[];
    /// The version that the publish wrote, once published
    version: CloudWorkbookVersion | null;
    /// Were the query results left out, too large to publish?
    resultsLeftOut: boolean;
}

/// A step of a publish as the publish reports it: the export, or a step of the cloud store
export type CloudPublishReport = { step: 'export' } | CloudPublishProgress;

/// Start a publish, the export runs
export function startCloudPublish(cloudId: string): CloudPublishStatus {
    return {
        phase: 'publishing',
        error: null,
        cloudId,
        steps: CLOUD_PUBLISH_STEPS.map(id => ({ id, status: id === 'export' ? IndicatorStatus.Running : IndicatorStatus.None, detail: null })),
        version: null,
        resultsLeftOut: false,
    };
}

/// A step runs, the steps that ran before succeeded. Data without tables is skipped.
export function cloudPublishStep(state: CloudPublishStatus, report: CloudPublishReport): CloudPublishStatus {
    if (report.step === 'export') return { ...startCloudPublish(state.cloudId), resultsLeftOut: state.resultsLeftOut };
    const steps = state.steps.map(step => {
        if (step.id === report.step) {
            if (report.step !== 'data') return { ...step, status: IndicatorStatus.Running };
            return report.total === 0
                ? { ...step, status: IndicatorStatus.Skip, detail: 'None' }
                : { ...step, status: IndicatorStatus.Running, detail: `${report.sent} of ${report.total}` };
        }
        return step.status === IndicatorStatus.Running ? { ...step, status: IndicatorStatus.Succeeded } : step;
    });
    return { ...state, steps };
}

/// The query results are too large, the publish starts again without them
export function cloudPublishWithoutResults(state: CloudPublishStatus): CloudPublishStatus {
    return { ...startCloudPublish(state.cloudId), resultsLeftOut: true };
}

/// The publish wrote a version
export function cloudPublishDone(state: CloudPublishStatus, version: CloudWorkbookVersion): CloudPublishStatus {
    return {
        ...state,
        phase: 'published',
        version,
        steps: state.steps.map(step => step.status === IndicatorStatus.Running || step.status === IndicatorStatus.None
            ? { ...step, status: IndicatorStatus.Succeeded, detail: step.id === 'finish' ? `Version ${version.version}` : step.detail }
            : step),
    };
}

/// The publish failed at the step that runs
export function cloudPublishFailed(state: CloudPublishStatus, error: string): CloudPublishStatus {
    return {
        ...state,
        phase: 'failed',
        error,
        steps: state.steps.map(step => step.status === IndicatorStatus.Running ? { ...step, status: IndicatorStatus.Failed } : step),
    };
}

const statuses = new Map<string, CloudPublishStatus>();
const listeners = new Set<() => void>();

function setStatus(workbookId: string, status: CloudPublishStatus | null): void {
    if (status == null) statuses.delete(workbookId);
    else statuses.set(workbookId, status);
    for (const listener of listeners) listener();
}

function updateStatus(workbookId: string, change: (state: CloudPublishStatus) => CloudPublishStatus): void {
    const status = statuses.get(workbookId);
    if (status != null) setStatus(workbookId, change(status));
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/// What a publish tells while it runs
export interface CloudPublishTracker {
    /// A step runs
    step: (report: CloudPublishReport) => void;
    /// The query results are too large, the publish starts again without them
    withoutResults: () => void;
}

/// Follow a publish of a workbook to a cloud, the status of the workbook tells its steps and how it ended
export function trackCloudPublish(
    workbookId: string,
    cloudId: string,
    publish: (tracker: CloudPublishTracker) => Promise<CloudWorkbookVersion>,
): Promise<CloudWorkbookVersion> {
    setStatus(workbookId, startCloudPublish(cloudId));
    const tracker: CloudPublishTracker = {
        step: report => updateStatus(workbookId, state => cloudPublishStep(state, report)),
        withoutResults: () => updateStatus(workbookId, cloudPublishWithoutResults),
    };
    const run = publish(tracker);
    run.then(
        version => updateStatus(workbookId, state => cloudPublishDone(state, version)),
        error => updateStatus(workbookId, state => cloudPublishFailed(state, stringifyError(error))),
    );
    return run;
}

/// Forget the publish of a workbook that ended, e.g. once its overlay is closed
export function clearCloudPublish(workbookId: string): void {
    if (statuses.get(workbookId)?.phase !== 'publishing') setStatus(workbookId, null);
}

/// The latest publish of a workbook in this session, null without
export function useCloudPublishStatus(workbookId: string): CloudPublishStatus | null {
    return React.useSyncExternalStore(subscribe, () => statuses.get(workbookId) ?? null);
}
