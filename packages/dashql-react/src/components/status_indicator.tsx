import * as React from 'react';

import { classNames } from '../dom/classnames.js';

import * as styles from './status_indicator.module.css';

export enum IndicatorStatus {
    None,
    Running,
    Failed,
    Succeeded,
    Blocked,
    Skip,
}

// The status colors are theme tokens of @akohn/dashql-react/styles/tokens.css, hosts can override them
export const STATUS_COLOR_IN_PROGRESS = 'var(--color_attention_fg)';
export const STATUS_COLOR_SUCCESS = 'var(--color_success_fg)';
export const STATUS_COLOR_FAILED = 'var(--color_danger_fg)';
export const STATUS_COLOR_OTHER = 'var(--color_neutral_fg)';

function getIndicatorColor(status: IndicatorStatus): string {
    switch (status) {
        case IndicatorStatus.Running:
            return STATUS_COLOR_IN_PROGRESS;
        case IndicatorStatus.Succeeded:
            return STATUS_COLOR_SUCCESS;
        case IndicatorStatus.Failed:
            return STATUS_COLOR_FAILED;
        default:
            return STATUS_COLOR_OTHER;
    }
}

/// The counts of a step over several items, e.g. a step of the restore of the runtime
interface ProgressCounts {
    readonly started: number;
    readonly succeeded: number;
    readonly skipped: number;
    readonly failed: number;
    /// Null until the total is known
    readonly total: number | null;
}

/// The status of a step, none until it has a counter
export function getStatusFromProgressCounter(counter: ProgressCounts | undefined): IndicatorStatus {
    if (counter?.total == null) {
        return IndicatorStatus.None;
    }
    if (counter.total == 0) {
        return IndicatorStatus.Skip;
    }
    if (counter.started == 0) {
        return IndicatorStatus.None;
    }
    if ((counter.failed + counter.skipped + counter.succeeded) >= counter.total) {
        const status = [
            [IndicatorStatus.Failed, counter.failed],
            [IndicatorStatus.Succeeded, counter.succeeded],
            [IndicatorStatus.Skip, counter.skipped],
        ];
        status.sort((l, r) => l[1] - r[1]);
        return status[2][0];
    }
    return IndicatorStatus.Running;
}



export interface StatusIndicatorProps {
    className?: string;
    status: IndicatorStatus;
    width?: string;
    height?: string;
    fill?: string;
}

export const StatusIndicator: React.FC<StatusIndicatorProps> = (props: StatusIndicatorProps) => {
    // SVG presentation attributes cannot resolve var(), the svg therefore takes the color and the shapes paint with currentColor
    const fill = props.fill || getIndicatorColor(props.status);
    let element = <div />;
    switch (props.status) {
        case IndicatorStatus.Running:
            element = (
                <svg
                    className={classNames(props.className)}
                    style={{ color: fill }}
                    width={props.width || '24px'}
                    height={props.height || '24px'}
                    viewBox="-8 -8 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                >
                    <g fill="none" fillRule="evenodd">
                        <circle cx="0" cy="0" r="7" opacity=".5"></circle>
                        <circle cx="0" cy="0" r="4" strokeWidth="0" fill="currentColor"></circle>
                        <circle cx="0" cy="0" r="7" strokeDasharray="12, 88" className={styles.status_running_spinner} />
                    </g>
                </svg>
            );
            break;
        case IndicatorStatus.Blocked:
        case IndicatorStatus.None:
            element = (
                <svg
                    className={classNames(props.className)}
                    style={{ color: fill }}
                    width={props.width || '24px'}
                    height={props.height || '24px'}
                    viewBox="-8 -8 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                >
                    <g fill="none" fillRule="evenodd">
                        <circle cx="0" cy="0" r="4" opacity=".5" strokeWidth="0" fill="currentColor"></circle>
                    </g>
                </svg>
            );
            break;
        case IndicatorStatus.Failed:
            element = (
                <svg
                    className={classNames(props.className)}
                    style={{ color: fill }}
                    width={props.width || '24px'}
                    height={props.height || '24px'}
                    viewBox="-0.5 -0.5 17 17"
                    fill="none"
                    strokeWidth="2"
                >
                    <g fill="none" fillRule="evenodd">
                        <path
                            fill="currentColor"
                            fillRule="evenodd"
                            d="M2.343 13.657A8 8 0 1113.657 2.343 8 8 0 012.343 13.657zM6.03 4.97a.75.75 0 00-1.06 1.06L6.94 8 4.97 9.97a.75.75 0 101.06 1.06L8 9.06l1.97 1.97a.75.75 0 101.06-1.06L9.06 8l1.97-1.97a.75.75 0 10-1.06-1.06L8 6.94 6.03 4.97z"
                        ></path>
                    </g>
                </svg>
            );
            break;
        case IndicatorStatus.Succeeded:
            element = (
                <svg
                    className={classNames(props.className)}
                    style={{ color: fill }}
                    width={props.width || '24px'}
                    height={props.height || '24px'}
                    viewBox="-0.5 -0.5 17 17"
                    fill="none"
                    strokeWidth="2"
                >
                    <g fill="none" fillRule="evenodd">
                        <path
                            fill="currentColor"
                            fillRule="evenodd"
                            d="M8 16A8 8 0 108 0a8 8 0 000 16zm3.78-9.72a.75.75 0 00-1.06-1.06L6.75 9.19 5.28 7.72a.75.75 0 00-1.06 1.06l2 2a.75.75 0 001.06 0l4.5-4.5z"
                        ></path>
                    </g>
                </svg>
            );
            break;
        case IndicatorStatus.Skip:
            element = (
                <svg
                    className={classNames(props.className)}
                    style={{ color: fill }}
                    width={props.width || '24px'}
                    height={props.height || '24px'}
                    viewBox="-0.5 -0.5 17 17"
                    fill="none"
                    strokeWidth="2"
                >
                    <g fill="none" fillRule="evenodd">
                        <path
                            fill="currentColor"
                            fillRule="evenodd"
                            d="M0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8Zm11.333-2.167a.825.825 0 0 0-1.166-1.166l-5.5 5.5a.825.825 0 0 0 1.166 1.166Z"
                        ></path>
                    </g>
                </svg>
            );
            break;
    }
    return element;
};

export interface StatusDotProps {
    className?: string;
    status: IndicatorStatus;
    /// The diameter in pixels
    size?: number;
    /// What the status means, the tooltip of the dot
    title?: string;
}

/// A status as a plain dot in the colors of the status indicator, for lines of text where the symbols are too much.
/// A running status pulses, the other statuses that are no outcome are faint like the dot of the indicator.
export const StatusDot: React.FC<StatusDotProps> = (props: StatusDotProps) => {
    const size = props.size ?? 7;
    return (
        <span
            className={classNames(styles.status_dot, props.className)}
            style={{ width: size, height: size, backgroundColor: getIndicatorColor(props.status) }}
            data-status={IndicatorStatus[props.status].toLowerCase()}
            title={props.title}
            aria-hidden="true"
        />
    );
};

const STATUS_CLASSES: Record<IndicatorStatus, string> = {
    [IndicatorStatus.None]: styles.neutral,
    [IndicatorStatus.Running]: styles.running,
    [IndicatorStatus.Failed]: styles.failed,
    [IndicatorStatus.Succeeded]: styles.succeeded,
    [IndicatorStatus.Blocked]: styles.neutral,
    [IndicatorStatus.Skip]: styles.neutral,
};

interface StatusPillProps {
    className?: string;
    status: IndicatorStatus;
    children: React.ReactNode;
}

/// A status in words: a pill in a tint of the color of the status with its dot
export function StatusPill(props: StatusPillProps): React.ReactElement {
    return (
        <span className={classNames(styles.pill, STATUS_CLASSES[props.status], props.className)}>
            <StatusDot status={props.status} size={8} />
            <span className={styles.pill_text}>{props.children}</span>
        </span>
    );
}
