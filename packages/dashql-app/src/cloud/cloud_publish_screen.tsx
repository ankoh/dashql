import * as React from 'react';

import { Button, ButtonSize, ButtonVariant } from '@akohn/dashql-react/components/button';
import { IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';
import { formatCompactBytes, formatElapsed } from '@akohn/dashql-react/format/query_progress_format';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import * as baseStyles from '@akohn/dashql-react/components/banner_page.module.css';
import { SetupSteps } from '../app/setup_steps.js';
import { useLogger } from '../host/logger_provider.js';
import {
    cancelCloudPublish, clearCloudPublish, showCloudPublish, useCloudPublishStatus, type CloudPublishStatus, type CloudPublishStep,
} from './cloud_publish_status.js';
import type { CloudPublishDependencies } from './cloud_publish_overlay.js';
import { useClouds } from './cloud_state.js';
import { useCloudWorkbooks } from './cloud_workbooks.js';

import * as styles from './cloud_publish_screen.module.css';

// The screen of a publish, a card in place of the views of the workbook: every step with its rows and how long it took,
// and the statement that the cloud runs with how long it runs already, so a publish that waits tells what it waits for.
// See docs/design/cloud.md.

const LOG_CTX = 'cloud_publish';

/// The time now, again every second while something runs
function useNow(running: boolean): number {
    const [now, setNow] = React.useState(Date.now);
    React.useEffect(() => {
        if (!running) return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [running]);
    return now;
}

/// How long something took, or runs already in whole seconds, null below a second
function elapsed(startedAt: number | null, endedAt: number | null, now: number): string | null {
    if (startedAt == null) return null;
    if (endedAt != null) return formatElapsed(endedAt - startedAt);
    const seconds = Math.floor((now - startedAt) / 1000);
    return seconds < 1 ? null : formatElapsed(seconds * 1000);
}

/// The rows of a step and its time, e.g. `1,200 of 5,000 rows · 12 s`
function stepDetail(step: CloudPublishStep, now: number): string | null {
    const count = (rows: number) => rows.toLocaleString('en-US');
    const unit = step.rows?.total === 1 ? 'row' : 'rows';
    const rows = step.rows == null ? null
        : step.rows.sent === step.rows.total || step.startedAt == null ? `${count(step.rows.total)} ${unit}`
            : `${count(step.rows.sent)} of ${count(step.rows.total)} ${unit}`;
    const parts = [step.detail ?? rows, elapsed(step.startedAt, step.endedAt, now)].filter(part => part != null);
    return parts.length === 0 ? null : parts.join(' · ');
}

export interface CloudPublishCardProps {
    status: CloudPublishStatus;
    workbookName: string;
    cloudName: string;
    /// Let the publish go on in the background
    onHide: () => void;
    onCancel: () => void;
    /// Publish again after a failure
    onRetry: () => void;
    /// Leave a publish that ended
    onClose: () => void;
}

/// The card of a publish
export function CloudPublishCard(props: CloudPublishCardProps): React.ReactElement {
    const { status } = props;
    const publishing = status.phase === 'publishing';
    const now = useNow(publishing);
    const title = status.phase === 'published' ? 'Published' : status.phase === 'failed' ? 'Publish Failed' : status.cancelling ? 'Cancelling Publish' : 'Publishing';
    const done = status.steps.filter(step => step.status === IndicatorStatus.Succeeded || step.status === IndicatorStatus.Skip).length;
    const statement = status.statement;
    const statementTime = statement == null ? null : elapsed(statement.startedAt, statement.endedAt, now);
    return (
        <section className={`${baseStyles.card} ${styles.card}`} aria-labelledby="cloud-publish-title" aria-busy={publishing || undefined}
            data-testid="cloud-publish-screen" data-phase={status.phase}>
            <div className={baseStyles.card_header}>
                <div className={baseStyles.card_header_left_container}>
                    <h1 id="cloud-publish-title" className={`${baseStyles.card_header_left_title} ${styles.title}`}>{title}</h1>
                </div>
                <div className={`${baseStyles.card_header_right_container} ${styles.total}`} data-testid="cloud-publish-total">
                    {[`${done} of ${status.steps.length} steps`, elapsed(status.startedAt, status.endedAt, now)].filter(part => part != null).join(' · ')}
                </div>
            </div>
            <div className={styles.body}>
                <div className={styles.name} title={props.workbookName}>{`${props.workbookName} to ${props.cloudName}`}</div>
                <div className={styles.steps}>
                    <SetupSteps compact steps={status.steps.map(step => ({
                        key: step.id,
                        label: step.label,
                        status: step.status,
                        detail: stepDetail(step, now),
                        testId: `cloud-publish-step-${step.id}`,
                    }))} />
                </div>
                {status.resultsLeftOut && (
                    <div className={styles.note}>The query results are too large to publish, the workbook is published without them.</div>
                )}
                {status.error != null && <div className={styles.error} role="alert">{status.error}</div>}
                {statement != null && (
                    <div className={styles.statement} data-testid="cloud-publish-statement">
                        <div className={styles.statement_header}>
                            <span>{statement.endedAt == null ? 'Waiting for the cloud to run' : 'The statement that failed'}</span>
                            <span>{[formatCompactBytes(statement.length), statementTime].filter(part => part != null).join(' · ')}</span>
                        </div>
                        <code className={styles.sql}>{statement.sql}{statement.length > statement.sql.length && '…'}</code>
                    </div>
                )}
            </div>
            <footer className={styles.footer}>
                {publishing ? (
                    <>
                        <Button size={ButtonSize.Small} variant={ButtonVariant.Invisible} onClick={props.onHide} data-testid="cloud-publish-hide">Continue in Background</Button>
                        <Button size={ButtonSize.Small} onClick={props.onCancel} disabled={status.cancelling} data-testid="cloud-publish-cancel">Cancel</Button>
                    </>
                ) : (
                    <>
                        {status.phase === 'failed' && <Button size={ButtonSize.Small} onClick={props.onRetry} data-testid="cloud-publish-retry">Try Again</Button>}
                        <Button size={ButtonSize.Small} variant={ButtonVariant.Primary} onClick={props.onClose} data-testid="cloud-publish-close">
                            {status.phase === 'published' ? 'Done' : 'Close'}
                        </Button>
                    </>
                )}
            </footer>
        </section>
    );
}

interface ScreenProps {
    workbookId: string;
    workbookName: string;
    dependencies?: CloudPublishDependencies;
}

/// The publish of a workbook, nothing without one. The screen shows while its workbook does, unless the publish goes on
/// in the background.
export function CloudPublishScreen(props: ScreenProps): React.ReactElement | null {
    const { workbookId } = props;
    const status = useCloudPublishStatus(workbookId);
    const { clouds } = useClouds();
    const { open, publish } = (props.dependencies?.useCloudWorkbooks ?? useCloudWorkbooks)();
    const logger = useLogger();
    // Once published, the version opens read-only, where Share as URL gives the link to the published workbook. Only a
    // screen that saw the publish run opens it, a publish that ended while another workbook was shown stays on its card.
    const openPublished = React.useEffectEvent(() => {
        const version = status?.version;
        if (status == null || version == null) return;
        const { cloudId } = status.request;
        // The steps of the publish ended, the card of the version takes over
        clearCloudPublish(workbookId);
        open(cloudId, version.workbookId, { versionId: version.versionId, preview: true, name: props.workbookName }).catch(error => {
            logger.error('Opening the published workbook failed', { workbookId, cloudId, error: stringifyError(error) }, LOG_CTX);
        });
    });
    const phase = status?.phase ?? null;
    const seenPublishing = React.useRef<string | null>(null);
    React.useEffect(() => {
        const published = phase === 'published' && seenPublishing.current === workbookId;
        seenPublishing.current = phase === 'publishing' ? workbookId : null;
        if (published) openPublished();
    }, [workbookId, phase]);
    if (status == null) return null;
    const request = status.request;
    return (
        <CloudPublishCard
            status={status}
            workbookName={props.workbookName}
            cloudName={clouds.find(cloud => cloud.connectionId === request.cloudId)?.connection.label.text ?? 'the cloud'}
            onHide={() => showCloudPublish(workbookId, false)}
            onCancel={() => cancelCloudPublish(workbookId)}
            onRetry={() => {
                publish(workbookId, request).catch(error => {
                    // The user cancelled it
                    if (error instanceof DOMException && error.name === 'AbortError') return;
                    logger.error('Publishing a workbook failed', { workbookId, cloudId: request.cloudId, error: stringifyError(error) }, LOG_CTX);
                });
            }}
            onClose={() => clearCloudPublish(workbookId)}
        />
    );
}
