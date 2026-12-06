import * as React from 'react';

import { IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import type { WorkbookTableName } from '@akohn/dashql/platform/storage/workbook_tables';
import type { CloudPublishPlanStep, CloudPublishProgress, CloudWorkbookVersion } from './cloud_store.js';
import type { CloudPublishRequest } from './cloud_workbooks.js';

// The publishes of the workbooks in this session: the publish screen shows their steps and the statement that the cloud
// runs, the bar of Wobble tells whether a publish runs and how it ended. See docs/design/cloud.md.

/// A step of a publish: the export, the steps of the cloud store, the refresh of the cloud, and the removal of what a
/// failed publish wrote
export interface CloudPublishStep {
    id: string;
    label: string;
    status: IndicatorStatus;
    /// The rows that were sent and all rows of the step, null for a step that sends no rows or doesn't know them yet
    rows: { sent: number; total: number } | null;
    /// A short detail instead of the rows, e.g. the number of the version
    detail: string | null;
    /// When the step started and ended, in milliseconds since the epoch
    startedAt: number | null;
    endedAt: number | null;
}

/// A statement of a publish
export interface CloudPublishStatement {
    /// The start of its text
    sql: string;
    /// The length of its text
    length: number;
    startedAt: number;
    /// Null while the cloud runs it
    endedAt: number | null;
}

/// The latest publish of a workbook to a cloud
export interface CloudPublishStatus {
    phase: 'publishing' | 'published' | 'failed';
    /// Why the publish failed
    error: string | null;
    /// Where the workbook is published to
    request: CloudPublishRequest;
    steps: CloudPublishStep[];
    /// The statement that the cloud runs, null between the statements. The one that failed once the publish failed.
    statement: CloudPublishStatement | null;
    /// The user cancelled the publish, it stops and removes what it wrote
    cancelling: boolean;
    /// The publish goes on in the background, the screen doesn't show it
    hidden: boolean;
    startedAt: number;
    endedAt: number | null;
    /// The version that the publish wrote, once published
    version: CloudWorkbookVersion | null;
    /// Were the query results left out, too large to publish?
    resultsLeftOut: boolean;
}

/// What a publish reports: the steps of the cloud store, and the refresh of the cloud after them as the step `refresh`
export type CloudPublishReport = CloudPublishProgress;

/// How much of a statement is kept to show it, an INSERT may hold 512 KiB
const STATEMENT_PREFIX = 400;

/// The names of the workbook tables as steps
const TABLE_LABELS: Partial<Record<WorkbookTableName, string>> = {
    workbook_connections: 'Connections',
    workbook_scripts: 'Scripts',
    connection_catalog_tables: 'Catalog Tables',
    connection_catalog_columns: 'Catalog Columns',
    connection_catalog_functions: 'Catalog Functions',
    connection_catalog_function_params: 'Catalog Function Parameters',
};

function stepLabel(step: CloudPublishPlanStep): string {
    if ('table' in step) return TABLE_LABELS[step.table] ?? step.table;
    if ('data' in step) {
        const kind = step.data === 'attachment' ? 'Attachment' : 'Result';
        return step.name == null ? kind : `${kind} ${step.name}`;
    }
    switch (step.id) {
        case 'check': return 'Check Cloud';
        case 'version': return 'Create Version';
        case 'finish': return 'Finish Version';
    }
}

function newStep(id: string, label: string, rows: CloudPublishStep['rows'] = null): CloudPublishStep {
    return { id, label, status: IndicatorStatus.None, rows, detail: null, startedAt: null, endedAt: null };
}

/// The step that runs ends
function endRunning(steps: CloudPublishStep[], status: IndicatorStatus, now: number): CloudPublishStep[] {
    return steps.map(step => step.status === IndicatorStatus.Running ? { ...step, status, endedAt: now } : step);
}

/// Start a publish, the export runs
export function startCloudPublish(request: CloudPublishRequest, now: number): CloudPublishStatus {
    return {
        phase: 'publishing',
        error: null,
        request,
        steps: [{ ...newStep('export', 'Export Workbook'), status: IndicatorStatus.Running, startedAt: now }],
        statement: null,
        cancelling: false,
        hidden: false,
        startedAt: now,
        endedAt: null,
        version: null,
        resultsLeftOut: false,
    };
}

/// Follow a report of a publish
export function cloudPublishReport(state: CloudPublishStatus, report: CloudPublishReport, now: number): CloudPublishStatus {
    switch (report.type) {
        case 'plan':
            return {
                ...state,
                steps: [
                    ...state.steps,
                    ...report.steps.map(step => newStep(step.id, stepLabel(step), 'table' in step ? { sent: 0, total: step.rows } : null)),
                    newStep('refresh', 'Refresh Cloud'),
                ],
            };
        case 'step':
            return {
                ...state,
                steps: endRunning(state.steps, IndicatorStatus.Succeeded, now)
                    .map(step => step.id === report.id ? { ...step, status: IndicatorStatus.Running, startedAt: now } : step),
            };
        case 'rows':
            return {
                ...state,
                steps: state.steps.map(step => step.status === IndicatorStatus.Running ? { ...step, rows: { sent: report.sent, total: report.total } } : step),
            };
        case 'statement':
            // The statement that failed stays while the publish removes what it wrote
            if (state.statement?.endedAt != null) return state;
            return { ...state, statement: { sql: report.sql.slice(0, STATEMENT_PREFIX), length: report.sql.length, startedAt: now, endedAt: null } };
        case 'answered':
            return state.statement?.endedAt != null ? state : { ...state, statement: null };
        case 'cleanup':
            return {
                ...state,
                // A cancelled statement didn't fail, the statements of the removal show instead
                statement: state.statement == null || state.cancelling ? null : { ...state.statement, endedAt: now },
                steps: [
                    ...endRunning(state.steps, state.cancelling ? IndicatorStatus.Skip : IndicatorStatus.Failed, now),
                    { ...newStep('cleanup', 'Remove Partial Upload'), status: IndicatorStatus.Running, startedAt: now },
                ],
            };
        case 'cleanup_failed':
            return {
                ...state,
                steps: state.steps.map(step => step.id === 'cleanup' ? { ...step, status: IndicatorStatus.Failed, detail: report.error, endedAt: now } : step),
            };
    }
}

/// The query results are too large, the publish starts again without them
export function cloudPublishWithoutResults(state: CloudPublishStatus, now: number): CloudPublishStatus {
    return { ...startCloudPublish(state.request, now), startedAt: state.startedAt, hidden: state.hidden, cancelling: state.cancelling, resultsLeftOut: true };
}

/// The publish wrote a version
export function cloudPublishDone(state: CloudPublishStatus, version: CloudWorkbookVersion, now: number): CloudPublishStatus {
    return {
        ...state,
        phase: 'published',
        version,
        statement: null,
        endedAt: now,
        steps: endRunning(state.steps, IndicatorStatus.Succeeded, now)
            .map(step => step.id === 'finish' ? { ...step, detail: `Version ${version.version}` } : step),
    };
}

/// The publish failed at the step that runs, or before it removed what it wrote
export function cloudPublishFailed(state: CloudPublishStatus, error: string, now: number): CloudPublishStatus {
    const removed = state.steps.some(step => step.id === 'cleanup' && step.status === IndicatorStatus.Running);
    return {
        ...state,
        phase: 'failed',
        error,
        endedAt: now,
        statement: state.statement == null ? null : { ...state.statement, endedAt: state.statement.endedAt ?? now },
        steps: endRunning(state.steps, removed ? IndicatorStatus.Succeeded : IndicatorStatus.Failed, now),
    };
}

const statuses = new Map<string, CloudPublishStatus>();
/// Cancel the publishes that run, by workbook
const controllers = new Map<string, AbortController>();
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
    /// Aborted when the user cancels the publish
    signal: AbortSignal;
    report: (report: CloudPublishReport) => void;
    /// The query results are too large, the publish starts again without them
    withoutResults: () => void;
}

/// Follow a publish of a workbook to a cloud, the status of the workbook tells its steps and how it ended. A publish that
/// was cancelled rejects with the reason of its signal and leaves no status.
export function trackCloudPublish(
    workbookId: string,
    request: CloudPublishRequest,
    publish: (tracker: CloudPublishTracker) => Promise<CloudWorkbookVersion>,
): Promise<CloudWorkbookVersion> {
    const controller = new AbortController();
    controllers.set(workbookId, controller);
    setStatus(workbookId, startCloudPublish(request, Date.now()));
    const run = publish({
        signal: controller.signal,
        report: report => updateStatus(workbookId, state => cloudPublishReport(state, report, Date.now())),
        withoutResults: () => updateStatus(workbookId, state => cloudPublishWithoutResults(state, Date.now())),
    }).catch(error => {
        throw controller.signal.aborted ? controller.signal.reason : error;
    });
    run.then(
        version => updateStatus(workbookId, state => cloudPublishDone(state, version, Date.now())),
        error => {
            if (controller.signal.aborted) setStatus(workbookId, null);
            else updateStatus(workbookId, state => cloudPublishFailed(state, stringifyError(error), Date.now()));
        },
    );
    return run;
}

/// Cancel the publish of a workbook: the statement that runs is cancelled, what the publish wrote is removed
export function cancelCloudPublish(workbookId: string): void {
    if (statuses.get(workbookId)?.phase !== 'publishing') return;
    updateStatus(workbookId, state => ({ ...state, cancelling: true }));
    controllers.get(workbookId)?.abort();
}

/// Show the publish of a workbook on its screen, or let it go on in the background
export function showCloudPublish(workbookId: string, shown: boolean): void {
    updateStatus(workbookId, state => ({ ...state, hidden: !shown }));
}

/// Forget the publish of a workbook that ended
export function clearCloudPublish(workbookId: string): void {
    if (statuses.get(workbookId)?.phase !== 'publishing') setStatus(workbookId, null);
}

/// The latest publish of a workbook in this session, null without
export function cloudPublishStatus(workbookId: string): CloudPublishStatus | null {
    return statuses.get(workbookId) ?? null;
}

export function useCloudPublishStatus(workbookId: string): CloudPublishStatus | null {
    return React.useSyncExternalStore(subscribe, () => cloudPublishStatus(workbookId));
}

/// Does the publish screen of a workbook show? It doesn't render again with the steps of the publish.
export function useCloudPublishShown(workbookId: string): boolean {
    return React.useSyncExternalStore(subscribe, () => statuses.get(workbookId)?.hidden === false);
}
