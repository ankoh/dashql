import * as React from 'react';
import * as styles from './workbench_toggle.module.css';

import { SymbolIcon } from '@akohn/dashql-react/components/symbol_icon';
import { ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { useWorkbenchHidden } from './workbench_hidden.js';

// The octicons show the sidebar on the right, flipped it sits on the left like the workbench
const CollapseSidebarIcon = SymbolIcon('sidebar_collapse_16');
const ExpandSidebarIcon = SymbolIcon('sidebar_expand_16');

/// Shows or hides the workbench next to the workbook, at the start of the bar of the views, the shell and the agent. A
/// compact window opens the workbench in a drawer instead.
export function WorkbenchToggle(props: { workbookId: string }): React.ReactElement {
    const [hidden, setHidden] = useWorkbenchHidden(props.workbookId);
    return (
        <IconButton
            className={styles.toggle}
            size={ButtonSize.Small}
            variant={ButtonVariant.Invisible}
            aria-label={hidden ? 'Show workbench' : 'Hide workbench'}
            aria-expanded={!hidden}
            data-testid="workbench-toggle"
            onClick={() => setHidden(!hidden)}
        >
            {hidden ? <ExpandSidebarIcon size={16} /> : <CollapseSidebarIcon size={16} />}
        </IconButton>
    );
}
