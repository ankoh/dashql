import * as React from 'react';

import type * as core from '@akohn/dashql';
import { useOptionalRuntime } from '@akohn/dashql-react/hooks';
import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import { CloudSetupPage, type CloudLinkRequest, type CloudSetupPageDependencies } from '../../cloud/cloud_setup_page.js';
import { useClouds } from '../../cloud/cloud_state.js';
import { useCloudWorkbooks, type CloudWorkbooks } from '../../cloud/cloud_workbooks.js';
import { useCloudConnections } from '../../connections/cloud_connection.js';
import { useLogger } from '../../host/logger_provider.js';

const LOG_CTX = 'cloud_link';

/// The parameter of a link that points to the cloud: `https://dashql.app/?cloud` asks to set up a cloud, a value opens
/// a published workbook (docs/design/cloud.md, Cloud Links)
export const CLOUD_QUERY_PARAMETER = 'cloud';

/// The value of the parameter `cloud` of a query string: null without it, empty for a link that asks to set up a cloud
export function cloudLinkParameter(search: string): string | null {
    return new URLSearchParams(search).get(CLOUD_QUERY_PARAMETER);
}

/// Drop the parameter `cloud` from the address of the document once its workbook opened, a reload doesn't open it again
function dropCloudLinkParameter(): void {
    const url = new URL(globalThis.location.href);
    if (!url.searchParams.has(CLOUD_QUERY_PARAMETER)) return;
    url.searchParams.delete(CLOUD_QUERY_PARAMETER);
    globalThis.history.replaceState(globalThis.history.state, '', url);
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
/// workbench. The start considers the cloud link once the app restored its state (`ready`). A link to a published
/// workbook sets up the cloud of the link and opens the workbook as a preview. Returns the page, null when it doesn't
/// show.
export function useCloudSetupGate(ready: boolean, cloudLink: string | null, dependencies?: CloudSetupGateDependencies): React.ReactElement | null {
    const { setupRequest } = useClouds();
    const runtime = useOptionalRuntime();
    const logger = useLogger();
    const openCloudWorkbook = (dependencies?.useOpenCloudWorkbook ?? useOpenCloudWorkbook)();
    const [reason, setReason] = React.useState<CloudSetupReason | null>(null);
    // The cloud that the page sets up, null to choose or add one
    const [target, setTarget] = React.useState<string | null>(null);
    // The link to a published workbook that the app was started with
    const [linked, setLinked] = React.useState<{ link: core.CloudLink | null; error: string | null } | null>(null);

    // The start of the app shows the page once after the setup, if a link points to the cloud. A link to a published
    // workbook sets up the cloud with its params, otherwise it lets the user choose or add one. A link that only asks
    // for the setup sets up the single cloud, otherwise it lets the user choose.
    const clouds = useCloudConnections();
    const startupConsidered = React.useRef(false);
    React.useEffect(() => {
        if (!ready || startupConsidered.current || runtime == null) return;
        startupConsidered.current = true;
        if (cloudLink == null) return;
        if (cloudLink === '') {
            setTarget(clouds.length === 1 ? clouds[0].connectionId : null);
        } else {
            let link: core.CloudLink | null = null;
            let error: string | null = null;
            try {
                link = runtime.core.readCloudLink(cloudLink);
            } catch (e) {
                error = stringifyError(e);
                logger.warn('The cloud link is broken', { error }, LOG_CTX);
            }
            const connection = link?.connection ?? null;
            const match = connection == null ? null : clouds.find(cloud => runtime.core.connectionParamsShareEqual(cloud.params, connection));
            setTarget(match?.connectionId ?? null);
            setLinked({ link, error });
        }
        setReason('startup');
    }, [ready, runtime, cloudLink, clouds, logger]);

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
            dropCloudLinkParameter();
            openCloudWorkbook(cloudId, link.workbookId, { versionId: link.versionId, preview: true, name: 'Linked Workbook' }).catch(error => {
                logger.error('Opening the workbook of a cloud link failed', { cloudId, cloudWorkbookId: link.workbookId, error: stringifyError(error) }, LOG_CTX);
            });
        },
    }, [linked, logger, openCloudWorkbook]);
    return reason == null ? null : (
        <CloudSetupPage startup={reason === 'startup'} connectionId={target} onChoose={setTarget} onDone={close} link={linkRequest} dependencies={dependencies} />
    );
}
