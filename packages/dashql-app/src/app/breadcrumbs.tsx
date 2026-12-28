import * as React from 'react';

import * as styles from './breadcrumbs.module.css';

/// A page above the shown one
export interface Breadcrumb {
    label: string;
    onClick: () => void;
}

interface Props {
    /// The pages above the shown one, from the top
    ancestors: readonly Breadcrumb[];
    /// The name of the shown page
    current: React.ReactNode;
}

/// Where a page of a compact window is, the way back up (docs/design/narrow_layouts.md). A wide window shows the pages
/// next to each other. Without room the page right above gives way first, then the name of the page.
export function Breadcrumbs(props: Props): React.ReactElement {
    return (
        <nav className={styles.breadcrumbs} aria-label="Breadcrumbs">
            <ol className={styles.list}>
                {props.ancestors.map((ancestor, i) => (
                    <li key={i} className={styles.ancestor}>
                        <button type="button" className={styles.link} title={ancestor.label} onClick={ancestor.onClick}>{ancestor.label}</button>
                        <span className={styles.separator} aria-hidden="true">/</span>
                    </li>
                ))}
                <li className={styles.current} aria-current="page">{props.current}</li>
            </ol>
        </nav>
    );
}
