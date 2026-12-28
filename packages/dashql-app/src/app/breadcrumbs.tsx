import * as React from 'react';

import { SymbolIcon } from '@akohn/dashql-react/components/symbol_icon';
import { useObservedSize } from '@akohn/dashql-react/components/size_observer';
import * as styles from './breadcrumbs.module.css';

const ChevronLeftIcon = SymbolIcon('chevron_left_16');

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
/// next to each other. Without room a single page above turns into an arrow, of several the one right above the shown page is
/// cut first, then the name of the page.
export function Breadcrumbs(props: Props): React.ReactElement {
    const navRef = React.useRef<HTMLElement>(null);
    const naturalRef = React.useRef<HTMLDivElement>(null);
    const room = useObservedSize(navRef);
    const natural = useObservedSize(naturalRef);
    const single = props.ancestors.length === 1 ? props.ancestors[0] : null;
    const back = single != null && room != null && natural != null && natural.width > room.width;
    return (
        <nav ref={navRef} className={styles.breadcrumbs} aria-label="Breadcrumbs">
            {/* The width of the names in full */}
            {single != null && (
                <div ref={naturalRef} className={styles.natural} aria-hidden="true">
                    {single.label}<span className={styles.separator}>/</span><b className={styles.natural_current}>{props.current}</b>
                </div>
            )}
            <ol className={styles.list}>
                {props.ancestors.map((ancestor, i) => (
                    <li key={i} className={styles.ancestor}>
                        <button type="button" className={styles.link} title={ancestor.label} aria-label={ancestor.label} onClick={ancestor.onClick}>
                            {back ? <ChevronLeftIcon size={16} /> : ancestor.label}
                        </button>
                        {!back && <span className={styles.separator} aria-hidden="true">/</span>}
                    </li>
                ))}
                <li className={styles.current} aria-current="page">{props.current}</li>
            </ol>
        </nav>
    );
}
