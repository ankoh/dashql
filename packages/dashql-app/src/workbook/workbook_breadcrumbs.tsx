import * as React from 'react';

import { Breadcrumbs } from '../app/breadcrumbs.js';
import { WorkbookViewMode, useWorkbookViewMode } from './workbook_view_mode.js';
import { WorkbookName } from './workbook_name.js';

/// The name of the workbook in the bar of a compact window and the way up to the list of the workbooks
export function WorkbookBreadcrumbs(props: { workbookId: string }): React.ReactElement {
    const { setMode } = useWorkbookViewMode();
    return <Breadcrumbs
        ancestors={[{ label: 'Workbooks', onClick: () => setMode(WorkbookViewMode.Workbooks) }]}
        current={<WorkbookName workbookId={props.workbookId} />}
    />;
}
