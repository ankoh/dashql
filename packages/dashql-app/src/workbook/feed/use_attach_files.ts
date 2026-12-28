import * as React from 'react';

import { stringifyError } from '@akohn/dashql/platform/logger/logger';
import { useRuntime } from '@akohn/dashql-react/hooks';
import type { ReportWorkbookEvent } from '../status/workbook_events.js';

/// Attaches files to a workbook and tells how it goes
export interface AttachFiles {
    attach: (files: File[]) => void;
    /// The number of files that are being attached to the workbook
    attaching: number;
    /// Why the last files were not attached
    error: string | null;
}

/// Attach files to a workbook, e.g. those dropped on its page or picked in its menu
export function useAttachFiles(workbookId: string, onEvent: ReportWorkbookEvent): AttachFiles {
    const runtime = useRuntime();
    const [error, setError] = React.useState<string | null>(null);
    const [attaching, setAttaching] = React.useState<{ workbookId: string; files: number } | null>(null);
    const attachFiles = React.useCallback(async (files: File[]) => {
        setError(null);
        if (files.length === 0) return;
        setAttaching({ workbookId, files: files.length });
        try {
            // The runtime names the attachments past the scripts and the other attachments, Parquet files only
            const outcome = await runtime.attachFiles(workbookId, files.map(file => ({ name: file.name, file })));
            if (outcome.refused.length > 0) {
                const refused = outcome.refused.join(', ');
                setError(`Only Parquet files can be attached: ${refused}`);
                onEvent(workbookId, { source: 'files', text: 'Only Parquet files can be attached', detail: refused, failed: true });
            }
            for (const attached of outcome.attached) onEvent(workbookId, { source: 'files', text: `Attached ${attached.fileName}` });
        } catch (e) {
            setError('Adding attachment failed');
            onEvent(workbookId, { source: 'files', text: 'Adding an attachment failed', detail: stringifyError(e), failed: true });
        } finally {
            setAttaching(null);
        }
    }, [workbookId, runtime, onEvent]);
    return {
        attach: files => void attachFiles(files),
        attaching: attaching?.workbookId === workbookId ? attaching.files : 0,
        error,
    };
}
