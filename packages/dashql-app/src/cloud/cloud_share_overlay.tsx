import * as React from 'react';

import * as styles from './cloud_share_overlay.module.css';

import type * as core from '@akohn/dashql';
import { AnchoredOverlay } from '@akohn/dashql-react/components/anchored_overlay';
import { SegmentedControl, SegmentedControlSize } from '@akohn/dashql-react/components/segmented_control';
import { AnchorAlignment, AnchorSide } from '@akohn/dashql-react/dom/anchored_position';
import { useOptionalRuntime } from '@akohn/dashql-react/hooks';
import type { WorkbookCloudLink } from '@akohn/dashql/platform/storage/storage_backend';
import { workbookCloudLink, type WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { shareLinkBase } from '../app/share_link_base.js';
import { ShareURLField } from '../workbook/persistence/share_url_field.js';
import { useCloudState, type CloudState } from './cloud_state.js';

// Share as URL of a preview: a link to the published workbook that the preview shows, for anyone who can log in to its
// cloud. It opens the latest version, or the version of the preview, on the app that it was shared from. The link of a
// local cloud opens only in this browser, the store of a local cloud elsewhere is another one. See docs/design/cloud.md,
// Cloud Links.

/// What a link opens: the latest version of the published workbook, also after another publish, or the version that
/// the preview shows
export type CloudLinkTarget = 'latest' | 'version';

/// The link of a preview, or why there is none
export interface CloudPreviewLink {
    url: string | null;
    error: string | null;
    /// Is the cloud the local cloud? Its link opens only in this browser.
    local: boolean;
}

/// The link to the published workbook of a preview: the store of the cloud, the workbook, the version only when the
/// link opens that one, and the params and the name of the cloud connection. The store is the one of the preview, or
/// the one of its cloud for a preview that was opened before the store had an id.
export function cloudPreviewLink(
    dql: Pick<core.DashQL, 'cloudLinkURL'>,
    cloud: Pick<CloudState, 'connection' | 'installation'> | null,
    link: WorkbookCloudLink | null,
    target: CloudLinkTarget,
    linkBase: string,
): CloudPreviewLink {
    if (link == null) return { url: null, error: 'The workbook is no preview of a published workbook.', local: false };
    if (cloud == null) return { url: null, error: 'The cloud of the published workbook is gone.', local: false };
    const local = cloud.connection.localCloud;
    const storeId = link.storeId ?? cloud.installation?.storeId ?? null;
    if (storeId == null) return { url: null, error: 'The cloud keeps no id of its store yet, update DashQL in the cloud to share its workbooks.', local };
    try {
        const url = dql.cloudLinkURL({
            storeId,
            connection: cloud.connection.params as unknown as Record<string, unknown>,
            name: cloud.connection.name ?? undefined,
            workbookId: link.workbookId,
            versionId: target === 'version' ? link.versionId : undefined,
        }, linkBase);
        return { url, error: null, local };
    } catch (error) {
        return { url: null, error: error instanceof Error ? error.message : String(error), local };
    }
}

interface PanelProps {
    link: CloudPreviewLink;
    target: CloudLinkTarget;
    setTarget: (target: CloudLinkTarget) => void;
    /// The copy button, the overlay focuses it
    buttonRef?: React.Ref<HTMLButtonElement>;
}

const TARGETS: [CloudLinkTarget, string][] = [['latest', 'Latest'], ['version', 'This Version']];

/// The link with its copy button and what it opens
export function CloudSharePanel(props: PanelProps): React.ReactElement {
    const { link, target, setTarget } = props;
    return (
        <div className={styles.overlay} data-testid="cloud-share-overlay">
            {link.error != null
                ? <div className={styles.error} role="alert" data-testid="cloud-share-error">{link.error}</div>
                : <ShareURLField url={link.url} ariaLabel="Cloud link" buttonRef={props.buttonRef} />}
            <div className={styles.settings}>
                <div id="cloud-share-target-label" className={styles.setting_name}>Opens</div>
                <SegmentedControl
                    aria-labelledby="cloud-share-target-label"
                    data-testid="cloud-share-target"
                    size={SegmentedControlSize.Small}
                    onChange={index => {
                        const next = TARGETS[index]?.[0];
                        if (next != null) setTarget(next);
                    }}
                >
                    {TARGETS.map(([value, label]) => (
                        <SegmentedControl.Button key={value} selected={target === value} data-target={value}>{label}</SegmentedControl.Button>
                    ))}
                </SegmentedControl>
                <div className={styles.hint} data-testid="cloud-share-hint">
                    {target === 'latest'
                        ? 'The link opens the latest version of the published workbook, also after the next publish.'
                        : 'The link opens the version that this preview shows.'}
                    {link.local
                        ? ' The workbooks of a local cloud stay in this browser, the link opens them only here.'
                        : ' Whoever opens it logs in to the cloud with their own account.'}
                </div>
            </div>
        </div>
    );
}

interface Props {
    /// The preview of a published workbook
    workbookScripts: WorkbookScripts;
    isOpen: boolean;
    setIsOpen: (open: boolean) => void;
    /// The button that opened the overlay
    anchorRef: React.RefObject<HTMLElement | null>;
}

/// Share as URL of a preview, at the button that opened it
export function CloudShareOverlay(props: Props): React.ReactElement {
    const buttonRef = React.useRef<HTMLButtonElement>(null);
    const link = workbookCloudLink(props.workbookScripts);
    const cloud = useCloudState(link?.connectionId);
    const runtime = useOptionalRuntime();
    const [target, setTarget] = React.useState<CloudLinkTarget>('latest');
    const shared = React.useMemo<CloudPreviewLink>(
        () => runtime == null ? { url: null, error: null, local: false } : cloudPreviewLink(runtime.core, cloud, link, target, shareLinkBase()),
        [runtime, cloud, link, target],
    );
    return (
        <AnchoredOverlay
            renderAnchor={null}
            open={props.isOpen}
            onClose={() => props.setIsOpen(false)}
            anchorRef={props.anchorRef}
            returnFocusRef={props.anchorRef}
            side={AnchorSide.OutsideBottom}
            align={AnchorAlignment.End}
            overlayProps={{ initialFocusRef: buttonRef }}
        >
            <CloudSharePanel link={shared} target={target} setTarget={setTarget} buttonRef={buttonRef} />
        </AnchoredOverlay>
    );
}
