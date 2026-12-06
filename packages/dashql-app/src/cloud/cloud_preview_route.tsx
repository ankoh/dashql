import * as React from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import type * as core from '@akohn/dashql';
import { useOptionalRuntime, useWorkbook } from '@akohn/dashql-react/hooks';
import { isCloudPreview, workbookCloudLink, type WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { CLOUD_QUERY_PARAMETER } from '../app/loading/cloud_setup_gate.js';
import { useRouteContext, workbookPath } from '../app/router.js';
import { findLinkedWorkbook } from './cloud_workbooks.js';

// The path of a preview: a preview shows at the path of its version in its store,
// `/clouds/<store>/workbooks/<workbook>/versions/<version>`, not at the path of the local workbook that holds it. So
// the address names what is shown, and a reload, a bookmark or the history opens the same version. See
// docs/design/cloud.md, Cloud Links.

/// The prefix of the paths of published workbooks
const CLOUD_PATH_PREFIX = '/clouds/';

/// The path of a preview in the app, null for a workbook that is no preview or a preview of a store without an id
export function cloudPreviewPath(dql: Pick<core.DashQL, 'cloudLinkURL'>, workbook: Pick<WorkbookScripts, 'cloud' | 'workbookMetadata'>): string | null {
    const link = isCloudPreview(workbook) ? workbookCloudLink(workbook) : null;
    if (link?.storeId == null) return null;
    try {
        return dql.cloudLinkURL({ storeId: link.storeId, workbookId: link.workbookId, versionId: link.versionId }, '');
    } catch {
        return null;
    }
}

/// The preview that the path of a version names, null for another path or a version without a preview
export function cloudPreviewOfPath(dql: Pick<core.DashQL, 'readCloudLink'>, path: string, workbooks: Iterable<WorkbookScripts>): string | null {
    let link: core.CloudLink | null;
    try {
        link = dql.readCloudLink(path, null);
    } catch {
        return null;
    }
    if (link?.versionId == null) return null;
    return findLinkedWorkbook(workbooks, link.workbookId, { versionId: link.versionId, preview: true })?.workbookId ?? null;
}

/// Is a path one of a published workbook?
export function isCloudPath(path: string): boolean {
    return path.startsWith(CLOUD_PATH_PREFIX);
}

/// Keeps the path of the workbook that is shown: a preview at the path of its version, an imported preview back at
/// the path of the local workbook. Once the workbook of a cloud link shows, the parameter that named the cloud goes.
/// Replaces the entry of the history, the route keeps its state.
export const CloudPreviewRoute: React.FC = () => {
    const location = useLocation();
    const navigate = useNavigate();
    const route = useRouteContext();
    const workbook = useWorkbook(route.workbookId);
    const runtime = useOptionalRuntime();
    const previewPath = runtime == null || workbook == null ? null : cloudPreviewPath(runtime.core, workbook);
    const workbookId = workbook?.workbookId ?? null;
    React.useEffect(() => {
        if (workbookId == null) return;
        const search = new URLSearchParams(location.search);
        const linked = previewPath != null && search.has(CLOUD_QUERY_PARAMETER);
        const pathname = previewPath ?? (isCloudPath(location.pathname) ? workbookPath(workbookId) : location.pathname);
        if (pathname === location.pathname && !linked) return;
        if (linked) search.delete(CLOUD_QUERY_PARAMETER);
        const query = search.toString();
        navigate({ pathname, search: query === '' ? '' : `?${query}`, hash: location.hash }, { replace: true, state: location.state });
    }, [navigate, location, previewPath, workbookId]);
    return null;
};
