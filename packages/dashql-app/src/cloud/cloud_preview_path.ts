import type * as core from '@akohn/dashql';
import { isCloudPreview, workbookCloudLink, type WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';

// The path of a preview, a module without imports of the app: the router navigates to it and the preview route keeps
// it, and the preview route imports the router. See docs/design/cloud.md, Cloud Links.

/// Is a path one of a published workbook?
export function isCloudPath(path: string): boolean {
    return path.startsWith('/clouds/');
}

/// The path of a preview in the app, null for a workbook that is no preview or a preview of an earlier version of DashQL,
/// whose link names no store
export function cloudPreviewPath(dql: Pick<core.DashQL, 'cloudLinkURL'>, workbook: Pick<WorkbookScripts, 'cloud' | 'workbookMetadata'>): string | null {
    const link = isCloudPreview(workbook) ? workbookCloudLink(workbook) : null;
    if (link?.storeId == null) return null;
    try {
        return dql.cloudLinkURL({ storeId: link.storeId, workbookId: link.workbookId, versionId: link.versionId }, '');
    } catch {
        return null;
    }
}
