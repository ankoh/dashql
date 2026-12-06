import * as React from 'react';
import symbols from '@akohn/dashql-svg-symbols';

import * as ActionList from '@akohn/dashql-react/components/action_list';
import { AnchoredOverlay } from '@akohn/dashql-react/components/anchored_overlay';
import { Button, ButtonSize, ButtonVariant } from '@akohn/dashql-react/components/button';
import { FileDirectoryIcon, PaperAirplaneIcon } from '@akohn/dashql-react/components/symbol_icon';
import { AnchorAlignment, AnchorSide } from '@akohn/dashql-react/dom/anchored_position';
import { ConnectionHealth, connectorInfoOf } from '@akohn/dashql/platform/connections/connection_state';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import { workbookCloudLink, type WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { SetupSteps } from '../app/setup_steps.js';
import { CONNECTION_HEALTH_COLORS } from '../connections/connection_status.js';
import { CONNECTOR_ICON_STYLE, useConnectorIcon } from '../connections/connector_icon.js';
import { useLogger } from '../host/logger_provider.js';
import { CLOUD_PAGE_SIZE, type CloudFolder } from './cloud_folders.js';
import { useCloudLogin } from './cloud_login.js';
import { clearCloudPublish, useCloudPublishStatus, type CloudPublishStatus, type CloudPublishStepId } from './cloud_publish_status.js';
import { useClouds, type CloudState } from './cloud_state.js';
import { useCloudWorkbooks, type CloudWorkbooks } from './cloud_workbooks.js';

import * as styles from './cloud_publish_overlay.module.css';

// The publish of a workbook to a cloud: the overlay asks where to, the cloud, the folder of a new published workbook and
// whether a linked workbook gets a new version, then shows the steps of the publish until it ends. The publish goes on
// when the overlay closes, the bar of Wobble tells it. See docs/design/cloud.md.

const LOG_CTX = 'cloud_publish';

const STEP_LABELS: Record<CloudPublishStepId, string> = {
    export: 'Export Workbook',
    scripts: 'Upload Scripts',
    data: 'Upload Attachments and Results',
    finish: 'Finish Version',
};

/// Can a cloud take a publish, and what it lacks
export function cloudPublishState(cloud: CloudState): { ready: boolean; text: string } {
    if (cloud.online && cloud.readable) return { ready: true, text: 'Ready' };
    if (cloud.online) return { ready: false, text: cloud.installation == null && cloud.loading ? 'Checking the cloud' : 'DashQL is not set up' };
    if (cloud.connection.connectionHealth === ConnectionHealth.CONNECTING) return { ready: false, text: 'Logging in' };
    return { ready: false, text: 'Not logged in' };
}

interface Props {
    workbookScripts: WorkbookScripts;
    isOpen: boolean;
    setIsOpen: (open: boolean) => void;
    /// The element that the overlay opens at, an anchor of its own without one
    anchorRef?: React.RefObject<HTMLElement | null>;
}

/// The overlay of a publish, at the menu item or the button that opened it
export function CloudPublishOverlay(props: Props): React.ReactElement {
    const ownAnchorRef = React.useRef<HTMLDivElement>(null);
    const workbookId = props.workbookScripts.workbookId;
    const close = () => {
        props.setIsOpen(false);
        // A publish that ended is forgotten once its overlay closes, the next one starts with the questions
        clearCloudPublish(workbookId);
    };
    return (
        <AnchoredOverlay
            renderAnchor={props.anchorRef != null ? null : () => <div ref={ownAnchorRef} />}
            open={props.isOpen}
            onClose={close}
            anchorRef={props.anchorRef ?? ownAnchorRef}
            returnFocusRef={props.anchorRef}
            side={AnchorSide.OutsideBottom}
            align={AnchorAlignment.End}
        >
            <CloudPublishPanel workbookScripts={props.workbookScripts} onClose={close} />
        </AnchoredOverlay>
    );
}

/// The hooks that a test replaces, e.g. the published workbooks of a cloud of the test
export interface CloudPublishDependencies {
    useCloudWorkbooks: typeof useCloudWorkbooks;
}

const DEFAULT_DEPENDENCIES: CloudPublishDependencies = { useCloudWorkbooks };

interface PanelProps {
    workbookScripts: WorkbookScripts;
    onClose: () => void;
    dependencies?: CloudPublishDependencies;
}

/// The questions of a publish, then its steps
export function CloudPublishPanel(props: PanelProps): React.ReactElement {
    const workbookId = props.workbookScripts.workbookId;
    const status = useCloudPublishStatus(workbookId);
    // A publish that ended shows until it is closed or published again
    return status != null
        ? <CloudPublishProgress workbookScripts={props.workbookScripts} status={status} onAgain={() => clearCloudPublish(workbookId)} onClose={props.onClose} />
        : <CloudPublishForm workbookScripts={props.workbookScripts} onClose={props.onClose} dependencies={props.dependencies} />;
}

function workbookName(scripts: WorkbookScripts): string {
    return scripts.name?.trim() || scripts.workbookMetadata.originalFileName || 'Untitled';
}

/// Where the workbook goes: the cloud, a new version or a new workbook, the folder of a new workbook
function CloudPublishForm(props: PanelProps): React.ReactElement {
    const { clouds, openSetup } = useClouds();
    const dependencies = props.dependencies ?? DEFAULT_DEPENDENCIES;
    const cloudWorkbooks = dependencies.useCloudWorkbooks();
    const logger = useLogger();
    const workbookId = props.workbookScripts.workbookId;
    const link = workbookCloudLink(props.workbookScripts);
    // The cloud of the link first, else the first that can take the publish
    const [cloudId, setCloudId] = React.useState<string | null>(() => (
        clouds.find(cloud => cloud.connectionId === link?.connectionId)
        ?? clouds.find(cloud => cloudPublishState(cloud).ready)
        ?? clouds[0]
    )?.connectionId ?? null);
    const cloud = clouds.find(candidate => candidate.connectionId === cloudId) ?? null;
    const state = cloud != null ? cloudPublishState(cloud) : null;
    const login = useCloudLogin(cloudId);
    // A workbook linked to a published workbook of the cloud adds a version to it by default
    const linkedHere = link != null && link.connectionId === cloudId;
    const [asNew, setAsNew] = React.useState(false);
    const newWorkbook = asNew || !linkedHere;
    const [folder, setFolder] = React.useState<CloudFolder | null>(null);
    // The folder picker starts at the top again, so does the folder
    const pickCloud = (next: string) => {
        setCloudId(next);
        setFolder(null);
    };
    const pickNew = (next: boolean) => {
        setAsNew(next);
        setFolder(null);
    };
    const publish = () => {
        if (cloudId == null) return;
        cloudWorkbooks.publish(workbookId, { cloudId, asNew: newWorkbook, folderId: newWorkbook ? folder?.folderId ?? null : null }).catch(error => {
            logger.error('Publishing a workbook failed', { workbookId, cloudId, error: stringifyError(error) }, LOG_CTX);
        });
    };
    const connectorIcon = useConnectorIcon();
    return (
        <section className={styles.panel} role="dialog" aria-label="Publish to Cloud" data-testid="cloud-publish-form">
            <header className={styles.header}>
                <h2 className={styles.title}>Publish to Cloud</h2>
                <div className={styles.subtitle} title={workbookName(props.workbookScripts)}>{workbookName(props.workbookScripts)}</div>
            </header>
            <div className={styles.section}>
                <div className={styles.label} id={`${workbookId}-publish-cloud`}>Cloud</div>
                <ActionList.List className={styles.list} role="listbox" aria-labelledby={`${workbookId}-publish-cloud`}>
                    {clouds.map(candidate => {
                        const candidateState = cloudPublishState(candidate);
                        const health = candidate.connection.connectionHealth;
                        return (
                            <ActionList.ListItem
                                key={candidate.connectionId}
                                role="option"
                                selected={candidate.connectionId === cloudId}
                                data-testid="cloud-publish-cloud"
                                data-cloud={candidate.connectionId}
                                onClick={() => pickCloud(candidate.connectionId)}
                            >
                                <ActionList.Leading>
                                    <svg width="16" height="16" aria-hidden="true">
                                        <use xlinkHref={`${symbols}#${connectorIcon(connectorInfoOf(candidate.connection))}`} style={CONNECTOR_ICON_STYLE} />
                                    </svg>
                                </ActionList.Leading>
                                <ActionList.ItemText>
                                    <ActionList.ItemTextTitle>{candidate.connection.label.text}</ActionList.ItemTextTitle>
                                    <ActionList.ItemTextDescription>{candidateState.text}</ActionList.ItemTextDescription>
                                </ActionList.ItemText>
                                <ActionList.Trailing>
                                    <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
                                        <circle cx="4" cy="4" r="4" style={{ fill: CONNECTION_HEALTH_COLORS[health] }} />
                                    </svg>
                                </ActionList.Trailing>
                            </ActionList.ListItem>
                        );
                    })}
                </ActionList.List>
                {/* A cloud that can't take the publish says what it lacks and offers the step */}
                {cloud != null && state != null && !state.ready && (
                    <div className={styles.hint} data-testid="cloud-publish-hint">
                        <span>{cloud.online ? 'Set up DashQL in the cloud to publish to it.' : 'Log in to the cloud to publish to it.'}</span>
                        {cloud.online
                            ? <Button size={ButtonSize.Small} onClick={() => openSetup(cloud.connectionId)} data-testid="cloud-publish-setup">Set Up</Button>
                            : <Button size={ButtonSize.Small} disabled={!login.available || cloud.connection.connectionHealth === ConnectionHealth.CONNECTING}
                                onClick={() => { void login.login(); }} data-testid="cloud-publish-login">Log In</Button>}
                    </div>
                )}
            </div>
            {linkedHere && (
                <div className={styles.section}>
                    <div className={styles.label} id={`${workbookId}-publish-as`}>Publish as</div>
                    <ActionList.List className={styles.list} role="listbox" aria-labelledby={`${workbookId}-publish-as`}>
                        <ActionList.ListItem role="option" selected={!asNew} data-testid="cloud-publish-version" onClick={() => pickNew(false)}>
                            <ActionList.ItemText>
                                <ActionList.ItemTextTitle>New Version</ActionList.ItemTextTitle>
                                <ActionList.ItemTextDescription>Of the workbook that it was published to</ActionList.ItemTextDescription>
                            </ActionList.ItemText>
                        </ActionList.ListItem>
                        <ActionList.ListItem role="option" selected={asNew} data-testid="cloud-publish-new" onClick={() => pickNew(true)}>
                            <ActionList.ItemText>
                                <ActionList.ItemTextTitle>New Workbook</ActionList.ItemTextTitle>
                                <ActionList.ItemTextDescription>A published workbook of its own</ActionList.ItemTextDescription>
                            </ActionList.ItemText>
                        </ActionList.ListItem>
                    </ActionList.List>
                </div>
            )}
            {/* A new published workbook lands in a folder, a new version stays where its workbook is */}
            {newWorkbook && cloud != null && state?.ready === true && (
                <CloudFolderPicker key={cloud.connectionId} cloud={cloud} list={cloudWorkbooks.list} onFolder={setFolder} />
            )}
            <footer className={styles.footer}>
                <Button size={ButtonSize.Small} variant={ButtonVariant.Invisible} onClick={props.onClose}>Cancel</Button>
                <Button size={ButtonSize.Small} variant={ButtonVariant.Primary} leadingVisual={PaperAirplaneIcon}
                    disabled={state?.ready !== true} onClick={publish} data-testid="cloud-publish-start">Publish</Button>
            </footer>
        </section>
    );
}

interface FolderPickerProps {
    cloud: CloudState;
    /// List a folder of the cloud
    list: CloudWorkbooks['list'];
    /// The folder that the workbook goes to, null at the top
    onFolder: (folder: CloudFolder | null) => void;
}

/// The folder of a new published workbook: the path from the top of the cloud and the folders of the folder that is
/// shown, which is the folder the workbook goes to. A click opens a folder, a segment of the path goes back up.
function CloudFolderPicker(props: FolderPickerProps): React.ReactElement {
    const { cloud, list, onFolder } = props;
    const [path, setPath] = React.useState<CloudFolder[]>([]);
    const folderId = path[path.length - 1]?.folderId ?? null;
    const [listing, setListing] = React.useState<{ folderId: string | null; folders: CloudFolder[] } | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    React.useEffect(() => {
        const abort = new AbortController();
        setError(null);
        list(cloud.connectionId, { folderId, limit: CLOUD_PAGE_SIZE }, abort.signal)
            .then(page => {
                if (abort.signal.aborted) return;
                setListing({ folderId, folders: page.entries.flatMap(entry => entry.kind === 'folder' ? [entry.folder] : []) });
            })
            .catch(e => { if (!abort.signal.aborted) setError(stringifyError(e)); });
        return () => abort.abort();
        // The listing is read again after a change of the cloud, e.g. a publish
    }, [list, cloud.connectionId, cloud.revision, folderId]);
    const open = (next: CloudFolder[]) => {
        setPath(next);
        onFolder(next[next.length - 1] ?? null);
    };
    const folders = listing?.folderId === folderId ? listing.folders : null;
    return (
        <div className={styles.section}>
            <div className={styles.label}>Folder</div>
            <nav className={styles.path} aria-label="Folder of the published workbook" data-testid="cloud-publish-path">
                <button type="button" className={styles.segment} onClick={() => open([])} aria-current={path.length === 0 ? 'location' : undefined}>
                    {cloud.connection.label.text}
                </button>
                {path.map((segment, index) => (
                    <React.Fragment key={segment.folderId}>
                        <span className={styles.separator} aria-hidden="true">/</span>
                        <button type="button" className={styles.segment} onClick={() => open(path.slice(0, index + 1))}
                            aria-current={index === path.length - 1 ? 'location' : undefined}>
                            {segment.name}
                        </button>
                    </React.Fragment>
                ))}
            </nav>
            {error != null ? <div className={styles.error} role="alert">{error}</div>
                : folders == null ? <div className={styles.note}>Reading the folders…</div>
                    : folders.length > 0 && (
                        <ActionList.List className={styles.folders} aria-label="Folders">
                            {folders.map(entry => (
                                <ActionList.ListItem key={entry.folderId} data-testid="cloud-publish-folder" onClick={() => open([...path, entry])}>
                                    <ActionList.Leading><FileDirectoryIcon size={16} /></ActionList.Leading>
                                    <ActionList.ItemText>{entry.name}</ActionList.ItemText>
                                </ActionList.ListItem>
                            ))}
                        </ActionList.List>
                    )}
        </div>
    );
}

interface ProgressProps {
    workbookScripts: WorkbookScripts;
    status: CloudPublishStatus;
    /// Ask again where to publish
    onAgain: () => void;
    onClose: () => void;
}

/// The steps of a publish and how it ended
function CloudPublishProgress(props: ProgressProps): React.ReactElement {
    const { status } = props;
    const { clouds } = useClouds();
    const cloudName = clouds.find(cloud => cloud.connectionId === status.cloudId)?.connection.label.text ?? 'the cloud';
    const title = status.phase === 'publishing' ? 'Publishing' : status.phase === 'published' ? 'Published' : 'Publish Failed';
    return (
        <section className={styles.panel} role="dialog" aria-label={title} aria-busy={status.phase === 'publishing' || undefined}
            data-testid="cloud-publish-progress" data-phase={status.phase}>
            <header className={styles.header}>
                <h2 className={styles.title}>{title}</h2>
                <div className={styles.subtitle}>{`${workbookName(props.workbookScripts)} to ${cloudName}`}</div>
            </header>
            <div className={styles.section}>
                <SetupSteps compact steps={status.steps.map(step => ({
                    key: step.id,
                    label: STEP_LABELS[step.id],
                    status: step.status,
                    detail: step.detail,
                    testId: `cloud-publish-step-${step.id}`,
                }))} />
                {status.resultsLeftOut && (
                    <div className={styles.note}>The query results are too large to publish, the workbook is published without them.</div>
                )}
                {status.phase === 'publishing' && <div className={styles.note}>The publish goes on when this closes.</div>}
                {status.error != null && <div className={styles.error} role="alert">{status.error}</div>}
            </div>
            <footer className={styles.footer}>
                {status.phase === 'failed' && (
                    <Button size={ButtonSize.Small} variant={ButtonVariant.Invisible} onClick={props.onAgain} data-testid="cloud-publish-again">Back</Button>
                )}
                <Button size={ButtonSize.Small} variant={status.phase === 'published' ? ButtonVariant.Primary : ButtonVariant.Default}
                    onClick={props.onClose} data-testid="cloud-publish-close">{status.phase === 'published' ? 'Done' : 'Close'}</Button>
            </footer>
        </section>
    );
}
