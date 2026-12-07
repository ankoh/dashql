import * as React from 'react';

import { LockIcon } from '@akohn/dashql-react/components/symbol_icon';

/// Is the shown workbook read-only? A preview of a published workbook is, until it is imported. The views hide what
/// runs or changes the workbook, the reducer and the runs refuse it as well. See docs/design/cloud.md.
export const WorkbookReadOnlyContext = React.createContext(false);

export function useWorkbookReadOnly(): boolean {
    return React.useContext(WorkbookReadOnlyContext);
}

/// The lock of a script of a read-only workbook, where the script runs or moves otherwise
export function ReadOnlyLock(props: { className: string; testId: string }): React.ReactElement {
    return (
        <span className={props.className} title="Read-only: import the workbook to run or change it"
            role="img" aria-label="Read-only" data-testid={props.testId}>
            <LockIcon size={14} />
        </span>
    );
}
