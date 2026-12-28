import * as React from 'react';
import * as styles from './workbook_area_header.module.css';

import { COMPACT_WIDTH_QUERY, useMediaQuery } from '@akohn/dashql-react/dom/media_query';
import { WorkbookBreadcrumbs } from './workbook_breadcrumbs.js';
import { WorkbenchToggle } from './navigation/workbench_toggle.js';
import { WorkbookBarSeparator } from './workbook_bar_separator.js';

interface Props {
    /// The title of the page
    title: string;
    /// The workbook that the page belongs to, the workbench next to the page picks another one
    workbookId: string;
    /// The controls at the end of the bar
    children?: React.ReactNode;
}

/// The bar at the top of the shell and the agent: the toggle of the workbench, a separator, the title, then
/// the controls of the page. A compact window has the breadcrumbs of the workbook in place of the title, the rail names
/// the page.
export function WorkbookAreaHeader(props: Props): React.ReactElement {
    const compact = useMediaQuery(COMPACT_WIDTH_QUERY);
    return (
        <header className={styles.header} data-electron-drag-region>
            {compact ? <WorkbookBreadcrumbs workbookId={props.workbookId} /> : <>
                <WorkbenchToggle workbookId={props.workbookId} />
                <WorkbookBarSeparator />
                <h1 className={styles.title}>{props.title}</h1>
            </>}
            {props.children != null && <div className={styles.end}>{props.children}</div>}
        </header>
    );
}
