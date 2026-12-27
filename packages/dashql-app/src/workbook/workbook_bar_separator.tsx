import * as React from 'react';
import * as styles from './workbook_bar_separator.module.css';

import { classNames } from '@akohn/dashql-react/dom/classnames';

/// The line between two groups of the bar at the top of the views, the shell and the agent
export function WorkbookBarSeparator(props: { className?: string }): React.ReactElement {
    return <div className={classNames(styles.separator, props.className)} role="separator" aria-orientation="vertical" data-testid="workbook-bar-separator" />;
}
