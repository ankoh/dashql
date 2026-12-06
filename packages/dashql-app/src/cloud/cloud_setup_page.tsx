import * as React from 'react';
import type * as core from '@akohn/dashql';

import * as baseStyles from '@akohn/dashql-react/components/banner_page.module.css';
import * as styles from './cloud_setup_page.module.css';

import { Button, ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { PencilIcon, PlusIcon, XIcon } from '@akohn/dashql-react/components/symbol_icon';
import { CompactNavBar } from '../app/navbar.js';
import { useConnection } from '@akohn/dashql-react/hooks';
import { ConnectionHealth, type ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import type { ConnectionParams } from '@akohn/dashql/platform/connections/connection_params';
import { useAddCloud, useCloudConnections, useCreateCloud, type NewCloudKind } from '../connections/cloud_connection.js';
import { HyperConnectorSettings } from '../connections/hyper_connection_settings.js';
import { SalesforceConnectorSettings } from '../connections/salesforce_connection_settings.js';
import { CloudCleanupLine } from './cloud_cleanup.js';
import { CloudConnectionInstaller } from './cloud_connection_installer.js';
import { useCloudLogin, useLocalCloudAutoLogin } from './cloud_login.js';
import { CloudConnectionRow, CloudLoginRow } from './cloud_connection_row.js';
import { isCloudReadable, useCloudState } from './cloud_state.js';
import { useCloudRemoval } from './cloud_deletion.js';
import type { CloudInstallation } from './cloud_store_schema.js';
import { countOf } from '../utils/count.js';

// The page that sets up the cloud, a card like the one of the app loader, shown before the workbench. See
// docs/design/cloud.md.
//
// It walks through the steps that a cloud still needs: choose the cloud or add a new one, log in to it, install or
// update DashQL in it. A new cloud is a connection of its own, never one of the connections of the workbooks. The
// number of workbooks of the cloud shows once the tables can be read, and the cleanup of the cloud once they are
// current. At the start of the app it closes itself when nothing is missing, and every step can be skipped: the app
// then goes on without the cloud. A cloud link sets up the cloud of the link, a cloud with its params or one that it
// adds, and opens the workbook of the link once the tables of the cloud can be read and hold the store of the link.

/// The step of the cloud setup that the page shows
export type CloudSetupStep = 'choose' | 'configure' | 'login' | 'install';

/// The step of a cloud, null to choose one
export function cloudSetupStep(cloud: ConnectionState | null, configuring: boolean): CloudSetupStep {
    if (cloud == null) return 'choose';
    if (cloud.connectionHealth === ConnectionHealth.ONLINE) return 'install';
    return configuring ? 'configure' : 'login';
}

/// A cloud link that the page sets up the cloud of
export interface CloudLinkRequest {
    /// The link, null if the parameter is no link
    link: core.CloudLink | null;
    /// Why the parameter is no link
    error: string | null;
    /// The cloud is the one of the link and its tables can be read: open the workbook of the link
    onReady: (cloudId: string) => void;
}

/// What a cloud is for a link, once the installer looked at it: the cloud of the link, a cloud whose tables can't be
/// read, or a cloud that holds another store
export type CloudLinkCheck = 'open' | 'unreadable' | 'other_store';

export function checkCloudLink(link: Pick<core.CloudLink, 'storeId'>, installation: CloudInstallation): CloudLinkCheck {
    if (!isCloudReadable(installation)) return 'unreadable';
    if (installation.storeId !== link.storeId) return 'other_store';
    return 'open';
}

export interface CloudSetupPageDependencies {
    useCloudLogin: typeof useCloudLogin;
    CompactNavBar: React.ComponentType;
}

const DEFAULT_DEPENDENCIES: CloudSetupPageDependencies = { useCloudLogin, CompactNavBar };

export interface CloudSetupPageProps {
    /// Shown at the start of the app: it closes itself once the cloud needs nothing, and skipping goes on without it
    startup: boolean;
    /// The cloud that the page sets up, null to choose or add one
    connectionId: string | null;
    /// Set up another cloud, null to choose again
    onChoose: (connectionId: string | null) => void;
    /// Close the page
    onDone: () => void;
    /// The cloud link that the page was opened for
    link?: CloudLinkRequest | null;
    dependencies?: CloudSetupPageDependencies;
}

export function CloudSetupPage(props: CloudSetupPageProps): React.ReactElement {
    const dependencies = props.dependencies ?? DEFAULT_DEPENDENCIES;
    const { CompactNavBar: NavBar } = dependencies;
    const chosen = useConnection(props.connectionId);
    const cloud = chosen?.cloud ? chosen : null;
    const cloudState = useCloudState(cloud?.connectionId);
    const { onChoose } = props;
    const removal = useCloudRemoval(cloud?.connectionId ?? '', cloud?.localCloud ?? false, () => onChoose(null));
    const [configuring, setConfiguring] = React.useState(false);
    const step = cloudSetupStep(cloud, configuring);
    const login = dependencies.useCloudLogin(cloud?.connectionId ?? null);
    const [installation, setInstallation] = React.useState<CloudInstallation | null>(null);
    const { onDone, startup } = props;
    const linkRequest = props.link ?? null;
    const link = linkRequest?.link ?? null;

    // The local cloud needs no login, it connects right away
    useLocalCloudAutoLogin(cloud, login);

    // The installer looked at the tables, at the start of the app the page goes on if nothing is missing
    // A cloud link waits for the cloud of the link instead
    const onInspected = React.useCallback((found: CloudInstallation) => {
        setInstallation(found);
        if (startup && link == null && found.state === 'current') onDone();
    }, [link, onDone, startup]);
    React.useEffect(() => setInstallation(null), [cloud?.connectionId]);

    // The cloud of a link opens the workbook of the link, once
    const linkCheck = link != null && step === 'install' && installation != null ? checkCloudLink(link, installation) : null;
    const opened = React.useRef(false);
    React.useEffect(() => {
        if (linkCheck !== 'open' || cloud == null || linkRequest == null || opened.current) return;
        opened.current = true;
        linkRequest.onReady(cloud.connectionId);
    }, [cloud, linkCheck, linkRequest]);

    let content: React.ReactNode;
    switch (step) {
        case 'choose':
            content = <ChooseCloudConnection link={linkRequest} onChoose={(connectionId, configure) => { onChoose(connectionId); setConfiguring(configure); }} />;
            break;
        case 'configure':
            content = (
                <div className={styles.settings} data-testid="cloud-setup-settings">
                    {cloud!.connectorType === ConnectorType.DBCOM
                        ? <SalesforceConnectorSettings connectionId={cloud!.connectionId} connector={ConnectorType.DBCOM} onClose={() => setConfiguring(false)} />
                        : <HyperConnectorSettings connectionId={cloud!.connectionId} onClose={() => setConfiguring(false)} />}
                </div>
            );
            break;
        case 'login':
            content = (
                <div className={styles.section} data-testid="cloud-setup-login">
                    <CloudLoginRow cloud={cloud!} login={login} errorClassName={styles.error}>
                        <IconButton variant={ButtonVariant.Invisible} size={ButtonSize.Small} aria-label="Edit settings"
                            disabled={cloud!.connectionHealth === ConnectionHealth.CONNECTING}
                            onClick={() => setConfiguring(true)} data-testid="cloud-setup-edit">
                            <PencilIcon size={16} />
                        </IconButton>
                    </CloudLoginRow>
                </div>
            );
            break;
        case 'install': {
            const stats = cloudState?.stats ?? null;
            content = (
                <div className={styles.section} data-testid="cloud-installation">
                    <CloudConnectionRow connection={cloud!} />
                    <CloudConnectionInstaller cloud={cloud!} onInspected={onInspected} />
                    {stats != null && (
                        <p className={styles.workbooks} data-testid="cloud-setup-workbooks">
                            {countOf(stats.workbooks, 'workbook')}{stats.folders > 0 ? `, ${countOf(stats.folders, 'folder')}` : ''}
                        </p>
                    )}
                    {installation?.state === 'current' && link == null && <CloudCleanupLine cloud={cloud!} />}
                    {linkCheck === 'unreadable' && (
                        <p className={styles.error} role="alert" data-testid="cloud-link-unreadable">
                            The workbooks of this cloud can't be read, it may not be the cloud of the link.
                        </p>
                    )}
                    {linkCheck === 'other_store' && (
                        <div className={styles.link_problem}>
                            <p className={styles.error} role="alert" data-testid="cloud-link-other-store">
                                This cloud holds other workbooks than the cloud of the link.
                            </p>
                            <Button size={ButtonSize.Small} onClick={() => onChoose(null)} data-testid="cloud-link-choose">Choose Another Cloud</Button>
                        </div>
                    )}
                </div>
            );
            break;
        }
    }

    const done = step === 'install' && installation != null && (installation.state === 'current' || installation.state === 'newer');
    return (
        <div className={baseStyles.page} data-electron-drag-region>
            <NavBar />
            <main className={baseStyles.banner_and_content_container}>
                <div className={baseStyles.content_container}>
                    <section className={`${baseStyles.card} ${step === 'configure' ? styles.card_wide : styles.card}`} data-testid="cloud-setup-page" data-step={step} aria-labelledby="cloud-setup-title">
                        <div className={baseStyles.card_header} data-electron-drag-region>
                            <div className={baseStyles.card_header_left_container}>
                                <h1 id="cloud-setup-title" className={`${baseStyles.card_header_left_title} ${styles.title}`}>Cloud</h1>
                            </div>
                            <div className={baseStyles.card_header_right_container}>
                                <IconButton aria-label="Close" size={ButtonSize.Small} variant={ButtonVariant.Invisible} onClick={onDone}>
                                    <XIcon size={16} />
                                </IconButton>
                            </div>
                        </div>
                        <div className={baseStyles.card_section}>
                            <div className={styles.content}>{content}</div>
                            <div className={baseStyles.card_actions}>
                                <div className={baseStyles.card_actions_left}>
                                    {cloud != null && step !== 'configure' && (
                                        <Button variant={ButtonVariant.Invisible} onClick={removal.run}
                                            data-testid={removal.deletes ? 'cloud-setup-delete' : 'cloud-setup-remove'}>
                                            {removal.deletes ? 'Delete Local Cloud' : 'Remove Cloud'}
                                        </Button>
                                    )}
                                    {step === 'configure' && (
                                        <Button variant={ButtonVariant.Invisible} onClick={() => setConfiguring(false)}>Back</Button>
                                    )}
                                </div>
                                <div className={baseStyles.card_actions_right}>
                                    <Button variant={done ? ButtonVariant.Primary : ButtonVariant.Default} onClick={onDone} data-testid="cloud-setup-done">
                                        {done ? 'Continue' : startup ? 'Continue Without Cloud' : 'Close'}
                                    </Button>
                                </div>
                            </div>
                        </div>
                    </section>
                </div>
            </main>
        </div>
    );
}

/// Choose a cloud or add a new one. A cloud link offers to add its cloud first.
function ChooseCloudConnection(props: { link: CloudLinkRequest | null; onChoose: (connectionId: string, configure: boolean) => void }): React.ReactElement {
    const clouds = useCloudConnections();
    const createCloud = useCreateCloud();
    const addCloud = useAddCloud();
    const link = props.link?.link ?? null;
    // The cloud of a link logs in with the params of the link, its settings can be edited after a failed login
    const connection = link?.connection ?? null;
    const addLinked = () => {
        if (connection == null) return;
        props.onChoose(addCloud(connection as ConnectionParams, link?.name ?? null).connectionId, false);
    };
    // A new cloud on a server asks for its settings first, the local cloud needs none
    const add = (kind: NewCloudKind) => props.onChoose(createCloud(kind).connectionId, kind !== 'local');
    // There is one local cloud, a connection of the embedded Hyper to the database of the local cloud
    const hasLocalCloud = clouds.some(connection => connection.localCloud);
    return (
        <div className={styles.section} data-testid="cloud-setup-choose">
            {props.link?.error != null && (
                <p className={styles.error} role="alert" data-testid="cloud-link-error">{`The cloud link is broken: ${props.link.error}`}</p>
            )}
            {link != null ? (
                <div className={styles.link_intro} data-testid="cloud-link-intro">
                    <p className={styles.intro}>
                        {connection != null
                            ? `The link opens a published workbook of ${link.name != null ? `the cloud ${link.name}` : 'a cloud'}. Add the cloud with the settings of the link, or set up the cloud that holds the workbook.`
                            : 'The link opens a published workbook of a cloud. Set up the cloud that holds the workbook.'}
                    </p>
                    {connection != null && (
                        <Button variant={ButtonVariant.Primary} size={ButtonSize.Small} leadingVisual={PlusIcon} onClick={addLinked} data-testid="cloud-link-add">
                            Add Cloud of the Link
                        </Button>
                    )}
                </div>
            ) : <p className={styles.intro}>Choose where DashQL keeps published workbooks.</p>}
            {clouds.map(connection => (
                <CloudConnectionRow key={connection.connectionId} connection={connection}>
                    <Button variant={ButtonVariant.Default} size={ButtonSize.Small} onClick={() => props.onChoose(connection.connectionId, false)}
                        data-testid="cloud-set-up-connection">
                        Set Up
                    </Button>
                </CloudConnectionRow>
            ))}
            <div className={styles.new_actions}>
                <Button variant={ButtonVariant.Default} size={ButtonSize.Small} leadingVisual={PlusIcon}
                    onClick={() => add(ConnectorType.HYPER)} data-testid="cloud-setup-new-hyper">
                    Hyper Server
                </Button>
                <Button variant={ButtonVariant.Default} size={ButtonSize.Small} leadingVisual={PlusIcon}
                    onClick={() => add(ConnectorType.DBCOM)} data-testid="cloud-setup-new-dbcom">
                    Database.com
                </Button>
                {!hasLocalCloud && (
                    <Button variant={ButtonVariant.Default} size={ButtonSize.Small} leadingVisual={PlusIcon}
                        onClick={() => add('local')} data-testid="cloud-setup-new-local">
                        Local Cloud
                    </Button>
                )}
            </div>
        </div>
    );
}
