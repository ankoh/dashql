import * as React from 'react';

import type * as core from '@akohn/dashql';
import { useOptionalRuntime } from '@akohn/dashql-react/hooks';
import type { WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import { CloudSetupPage, type CloudLinkRequest, type CloudSetupPageDependencies } from '../../cloud/cloud_setup_page.js';
import { useClouds, type CloudState } from '../../cloud/cloud_state.js';
import { findLinkedWorkbook, useCloudWorkbooks, type CloudWorkbooks } from '../../cloud/cloud_workbooks.js';
import { useLogger } from '../../host/logger_provider.js';

const LOG_CTX = 'cloud_link';

/// The parameter of a link that points to the cloud: `https://dashql.app/?cloud` asks to set up a cloud, a value names
/// the cloud connection of the published workbook of the path (docs/design/cloud.md, Cloud Links)
export const CLOUD_QUERY_PARAMETER = 'cloud';

/// The value of the parameter `cloud` of a query string: null without it, empty for a link that asks to set up a cloud
export function cloudLinkParameter(search: string): string | null {
    return new URLSearchParams(search).get(CLOUD_QUERY_PARAMETER);
}

/// Where the app was started: the path of the route and the parameter `cloud` of the document
export interface CloudLinkLocation {
    path: string;
    parameter: string | null;
}

/// The cloud that a link names: the cloud whose tables hold the store of the link, a cloud with the params of the
/// link, or the single cloud when the link names none. Null to choose or add one.
export function cloudOfLink(
    dql: Pick<core.DashQL, 'connectionParamsShareEqual'>,
    link: core.CloudLink,
    clouds: readonly Pick<CloudState, 'connectionId' | 'connection' | 'installation'>[],
): string | null {
    const store = clouds.find(cloud => cloud.installation?.storeId === link.storeId);
    if (store != null) return store.connectionId;
    const connection = link.connection;
    if (connection != null) return clouds.find(cloud => dql.connectionParamsShareEqual(cloud.connection.params, connection))?.connectionId ?? null;
    return clouds.length === 1 ? clouds[0].connectionId : null;
}

/// Is the version of a link shown by a preview already? The app opens it at the start, the cloud isn't needed.
function previewShown(link: core.CloudLink, workbooks: Iterable<WorkbookScripts>): boolean {
    return link.versionId != null && findLinkedWorkbook(workbooks, link.workbookId, { versionId: link.versionId, preview: true }) != null;
}

/// Why the page of the cloud setup shows
type CloudSetupReason = 'startup' | 'requested';

/// The hooks of the gate that a test replaces: those of the page, and the open of the published workbook of a link
export interface CloudSetupGateDependencies extends CloudSetupPageDependencies {
    useOpenCloudWorkbook?: () => CloudWorkbooks['open'];
}

function useOpenCloudWorkbook(): CloudWorkbooks['open'] {
    return useCloudWorkbooks().open;
}

/// Show the page of the cloud setup before the workbench: once at the start of the app when a link points to the cloud,
/// and whenever Cloud Workbooks of the sidebar or the overview of a cloud ask for it. Any other start goes to the
/// workbench. The start considers the cloud link once the app restored its state (`ready`). The path of a published
/// workbook sets up the cloud of the link and opens the workbook as a preview, unless a preview shows its version
/// already. Returns the page, null when it doesn't show.
export function useCloudSetupGate(ready: boolean, location: CloudLinkLocation, dependencies?: CloudSetupGateDependencies): React.ReactElement | null {
    const { setupRequest, clouds } = useClouds();
    const runtime = useOptionalRuntime();
    const logger = useLogger();
    const openCloudWorkbook = (dependencies?.useOpenCloudWorkbook ?? useOpenCloudWorkbook)();
    const [reason, setReason] = React.useState<CloudSetupReason | null>(null);
    // The cloud that the page sets up, null to choose or add one
    const [target, setTarget] = React.useState<string | null>(null);
    // The link to a published workbook that the app was started with
    const [linked, setLinked] = React.useState<{ link: core.CloudLink | null; error: string | null } | null>(null);

    // The start of the app shows the page once after the setup, if a link points to the cloud. The path of a published
    // workbook sets up its cloud (`cloudOfLink`), otherwise the page lets the user choose or add one. A link that only
    // asks for the setup sets up the single cloud, otherwise it lets the user choose.
    const startupConsidered = React.useRef(false);
    React.useEffect(() => {
        if (!ready || startupConsidered.current || runtime == null) return;
        startupConsidered.current = true;
        let link: core.CloudLink | null = null;
        let error: string | null = null;
        try {
            link = runtime.core.readCloudLink(location.path, location.parameter);
        } catch (e) {
            error = stringifyError(e);
            logger.warn('The cloud link is broken', { error }, LOG_CTX);
        }
        if (link == null && error == null) {
            if (location.parameter == null) return;
            setTarget(clouds.length === 1 ? clouds[0].connectionId : null);
        } else {
            if (link != null && previewShown(link, runtime.store.all('workbook').values())) return;
            setTarget(link == null ? null : cloudOfLink(runtime.core, link, clouds));
            setLinked({ link, error });
        }
        setReason('startup');
    }, [ready, runtime, location, clouds, logger]);

    // The app asks for the page, it sets up a cloud without a link
    const seenRequest = React.useRef(setupRequest?.id ?? 0);
    React.useEffect(() => {
        if (setupRequest == null || setupRequest.id === seenRequest.current) return;
        seenRequest.current = setupRequest.id;
        setTarget(setupRequest.connectionId);
        setLinked(null);
        setReason('requested');
    }, [setupRequest]);

    const close = React.useCallback(() => setReason(null), []);
    // The cloud of the link can be read: the page closes and the workbook opens, its card shows the steps or what failed
    const linkRequest = React.useMemo<CloudLinkRequest | null>(() => linked == null ? null : {
        ...linked,
        onReady: (cloudId: string) => {
            const link = linked.link;
            setReason(null);
            if (link == null) return;
            // The preview shows at the path of its version, the parameter of the link goes (`CloudPreviewRoute`)
            openCloudWorkbook(cloudId, link.workbookId, { versionId: link.versionId, preview: true, name: 'Linked Workbook' }).catch(error => {
                logger.error('Opening the workbook of a cloud link failed', { cloudId, cloudWorkbookId: link.workbookId, error: stringifyError(error) }, LOG_CTX);
            });
        },
    }, [linked, logger, openCloudWorkbook]);
    return reason == null ? null : (
        <CloudSetupPage startup={reason === 'startup'} connectionId={target} onChoose={setTarget} onDone={close} link={linkRequest} dependencies={dependencies} />
    );
}
