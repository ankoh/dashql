import * as React from 'react';
import * as styles from './outdated_result.module.css';

import { classNames } from '@akohn/dashql-react/dom/classnames';
import { AlertIcon, UnlinkIcon } from '@akohn/dashql-react/components/symbol_icon';
import { Tooltip } from '@akohn/dashql-react/components/tooltip';
import type { OutdatedResult } from '@akohn/dashql-react/models/outdated_result';

// A result that a script shows although it no longer fits the script (`outdated` of the script model, see
// docs/design/workbook_results.md, Outdated Results): every view of a result fades it and tells in one row along its
// bottom why no run replaced it and the values that it doesn't show. A card that hides its result shows an icon instead.

/// The class of the element of an outdated result, it fades the result
export const OUTDATED_RESULT_CLASS = styles.faded;

/// What the badge and the strip call the reason: the offline connection by its name, `Outdated` while it is online
function reasonOf(outdated: OutdatedResult): string {
    return outdated.offline ? `${outdated.connectionName} offline` : 'Outdated';
}

/// The inputs that the result doesn't show, e.g. `:min_month = 6`
function InputValues(props: { outdated: OutdatedResult }): React.ReactElement {
    const { inputs, upstream } = props.outdated;
    if (inputs.length === 0) return <>Not updated since {upstream ?? 'the script'} changed</>;
    return (
        <>
            Not updated for{' '}
            {inputs.map((input, i) => (
                <React.Fragment key={input.name}>
                    {i > 0 && ', '}
                    <code className={styles.value}>:{input.name} = {input.literal ?? 'unset'}</code>
                </React.Fragment>
            ))}
        </>
    );
}

/// The row of an outdated result as text, e.g. "Hyper offline: not updated for :min_month = 6"
function describe(outdated: OutdatedResult): string {
    const values = outdated.inputs.map(input => `:${input.name} = ${input.literal ?? 'unset'}`).join(', ');
    const changed = `not updated since ${outdated.upstream ?? 'the script'} changed`;
    return `${reasonOf(outdated)}: ${values.length > 0 ? `not updated for ${values}` : changed}`;
}

/// The icon of a card whose result is outdated while the card hides its result, e.g. a collapsed card of the board or a
/// folded result of the feed. Its tooltip is the row that the result would show.
export function OutdatedResultIcon(props: { outdated: OutdatedResult; className?: string }): React.ReactElement {
    const Icon = props.outdated.offline ? UnlinkIcon : AlertIcon;
    const text = describe(props.outdated);
    return (
        <Tooltip type="description" direction="s" text={text}>
            <span className={`${styles.icon} ${props.className ?? ''}`} role="img" aria-label={text} tabIndex={0}
                data-testid="outdated-result-icon">
                <Icon size={12} />
            </span>
        </Tooltip>
    );
}

interface OutdatedResultStripProps {
    outdated: OutdatedResult;
    /// Run the script, offered while the connection is online
    onRun?: () => void;
    className?: string;
}

/// The strip along the bottom of an outdated result: why no run replaced it and the values that it doesn't show. While
/// the connection is online it offers to run the script, an offline connection is connected where the connections are.
export function OutdatedResultStrip(props: OutdatedResultStripProps): React.ReactElement {
    const { outdated } = props;
    const Icon = outdated.offline ? UnlinkIcon : AlertIcon;
    const action = !outdated.offline && props.onRun != null
        && <button type="button" className={styles.action} onClick={props.onRun}>Run</button>;
    return (
        <div className={`${styles.strip} ${props.className ?? ''}`} role="status" data-testid="outdated-result-strip"
            data-offline={outdated.offline || undefined}>
            {/* One line: a description that doesn't fit next to the reason wraps below it and is hidden whole */}
            <span className={styles.line}>
                <span className={styles.reason}>
                    <Icon size={12} />
                    <strong>{reasonOf(outdated)}</strong>
                </span>
                <span className={styles.detail}><InputValues outdated={outdated} /></span>
            </span>
            {action}
        </div>
    );
}

interface OutdatedResultFrameProps {
    /// Why the result is outdated, null while it fits the script
    outdated: OutdatedResult | null;
    /// Run the script, offered while the connection is online
    onRun?: () => void;
    /// The class of the element around the result
    className?: string;
    stripClassName?: string;
    ref?: React.Ref<HTMLDivElement>;
    children?: React.ReactNode;
}

/// A result that fades while it is outdated, followed by the strip that tells why. The result stays mounted when it fades
/// or fits again.
export function OutdatedResultFrame(props: OutdatedResultFrameProps): React.ReactElement {
    const { outdated } = props;
    return (
        <>
            <div ref={props.ref} className={classNames(props.className, outdated != null ? styles.faded : null) || undefined}>
                {props.children}
            </div>
            {outdated != null && <OutdatedResultStrip outdated={outdated} className={props.stripClassName} onRun={props.onRun} />}
        </>
    );
}

/// The scripts of a workbook whose results are outdated while their connections are offline, as the note next to the
/// inputs counts them
export interface OutdatedResultsSummary {
    /// How many scripts that read inputs show outdated results
    count: number;
    /// The names of their offline connections, empty while every connection is online
    offlineConnections: string[];
}

/// The note next to the inputs of a workbook: how many results don't show the values of the inputs, and the offline
/// connections that are why
export function OutdatedInputsNote(props: { summary: OutdatedResultsSummary }): React.ReactElement {
    const { count, offlineConnections } = props.summary;
    const offline = offlineConnections.length > 0;
    const Icon = offline ? UnlinkIcon : AlertIcon;
    return (
        <span className={styles.note} role="status" data-testid="outdated-inputs-note">
            <Icon size={12} />
            <span>
                {count === 1 ? '1 result doesn\'t' : `${count} results don't`} show these values
                {offline && `, ${offlineConnections.join(', ')} ${offlineConnections.length === 1 ? 'is' : 'are'} offline`}
            </span>
        </span>
    );
}
