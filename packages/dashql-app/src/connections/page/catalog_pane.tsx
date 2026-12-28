import * as React from 'react';
import type * as core from '@akohn/dashql';
import { List, type RowComponentProps, useListRef } from 'react-window';

import { ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { useObservedSize } from '@akohn/dashql-react/components/size_observer';
import { DatabaseIcon, FileDirectoryIcon, SearchIcon, TableIcon, XIcon } from '@akohn/dashql-react/components/symbol_icon';
import { TextInput } from '@akohn/dashql-react/components/text_input';
import { TextInputAction } from '@akohn/dashql-react/components/text_input_action';
import { TreeEntry } from '@akohn/dashql-react/components/tree_entry';
import { VerticalScrollShadows } from '@akohn/dashql-react/components/vertical_scroll_shadows';
import { useMediaQuery } from '@akohn/dashql-react/dom/media_query';
import { classNames } from '@akohn/dashql-react/dom/classnames';
import type { RelationNames } from '../../app/router.js';
import { catalogRows, relationKey, type CatalogRow } from '../connection_catalog.js';
import * as styles from './connections_page.module.css';

const ROW_HEIGHT = 28;
/// A row on a touch screen, tall enough to hit with a finger (docs/design/narrow_layouts.md)
const TOUCH_ROW_HEIGHT = 36;
/// The space above the first and below the last row. It belongs to these rows, so that it scrolls with them.
const EDGE_PADDING = 8;

const ROW_ICONS = { database: DatabaseIcon, schema: FileDirectoryIcon, table: TableIcon };

interface Props {
    /// The catalog as the filter leaves it
    catalog: core.DashQLFlatCatalog;
    /// The tables of the catalog without the filter
    tableCount: number;
    filter: string;
    onFilter: (filter: string) => void;
    /// The relation that shows next to the catalog
    selected: RelationNames | null;
    /// Show a relation, or none
    onSelect: (relation: RelationNames | null) => void;
    /// What an empty catalog shows
    empty: React.ReactNode;
}

/// The catalog of a connection: a tree of its databases, schemas and tables with a filter. The columns of a table show
/// next to it, the tree only counts them.
export function CatalogPane(props: Props): React.ReactElement {
    const { catalog, selected } = props;
    const filtered = props.filter.trim() !== '';
    // The rows that the user expanded or collapsed, apart for the tree with a filter
    const [toggled, setToggled] = React.useState<ReadonlyMap<string, boolean>>(new Map());
    const toggleKey = (key: string) => `${filtered ? 'filtered' : 'all'}:${key}`;
    const rows = React.useMemo(() => catalogRows(catalog.read(), (key, kind, siblings) => {
        // The databases are expanded, a schema once it is the only one, holds the selected table or a filter picked it
        const holdsSelected = selected != null && key === JSON.stringify([selected.database, selected.schema]);
        return toggled.get(`${filtered ? 'filtered' : 'all'}:${key}`)
            ?? (kind === 'database' || filtered || siblings === 1 || holdsSelected);
    }), [catalog, filtered, selected, toggled]);

    const containerRef = React.useRef<HTMLDivElement>(null);
    const size = useObservedSize(containerRef);
    const listRef = useListRef(null);
    const getScrollElement = React.useCallback(() => listRef.current?.element ?? null, [listRef]);
    const baseRowHeight = useMediaQuery('(pointer: coarse)') ? TOUCH_ROW_HEIGHT : ROW_HEIGHT;
    const rowCount = rows.length;
    const rowHeight = React.useCallback((index: number) => baseRowHeight
        + (index === 0 ? EDGE_PADDING : 0)
        + (index === rowCount - 1 ? EDGE_PADDING : 0), [baseRowHeight, rowCount]);

    // A table that the URL names scrolls into view, one that the user picks is in view
    const selectedKey = selected == null ? null : relationKey(selected);
    const selectedIndex = selectedKey == null ? -1 : rows.findIndex(row => row.key === selectedKey);
    const measured = size != null && size.height > 0;
    const revealSelected = React.useEffectEvent(() => {
        if (measured && selectedIndex >= 0) listRef.current?.scrollToRow({ index: selectedIndex, align: 'auto' });
    });
    React.useEffect(() => revealSelected(), [measured, selectedKey]);

    const rowProps: CatalogRowsProps = {
        rows,
        selectedKey,
        onClick: row => {
            if (row.relation == null) {
                setToggled(current => new Map(current).set(toggleKey(row.key), !row.expanded));
            } else if (row.key === selectedKey) {
                // The schema stays expanded without its selected table
                const schemaKey = JSON.stringify([row.relation.database, row.relation.schema]);
                setToggled(current => new Map(current).set(toggleKey(schemaKey), true));
                props.onSelect(null);
            } else props.onSelect(row.relation);
        },
    };
    return (
        <section className={classNames(styles.pane, styles.catalog_pane)} aria-label="Catalog" data-testid="connection-catalog">
            <header className={styles.pane_header}>
                <h2 className={styles.pane_title}>Catalog</h2>
                <CatalogFilter tableCount={props.tableCount} filter={props.filter} onFilter={props.onFilter} />
            </header>
            <div ref={containerRef} className={styles.catalog_rows}>
                {rows.length === 0
                    ? <div className={styles.notice}>{filtered ? 'No table matches the filter' : props.empty}</div>
                    : <>
                        <List
                            listRef={listRef}
                            style={{ width: size?.width ?? 200, height: size?.height ?? 200 }}
                            rowCount={rowCount}
                            rowHeight={rowHeight}
                            rowComponent={CatalogRowView}
                            rowProps={rowProps}
                        />
                        <VerticalScrollShadows getScrollElement={getScrollElement} refreshKey={rows.length} />
                    </>}
            </div>
        </section>
    );
}

/// The filter of the tables: a button that expands to an input, like the searches of a result table
function CatalogFilter({ tableCount, filter, onFilter }: Pick<Props, 'tableCount' | 'filter' | 'onFilter'>): React.ReactElement {
    const [expanded, setExpanded] = React.useState(filter !== '');
    const buttonRef = React.useRef<HTMLButtonElement>(null);
    const close = () => {
        onFilter('');
        setExpanded(false);
        requestAnimationFrame(() => buttonRef.current?.focus());
    };
    if (!expanded) {
        return (
            <IconButton
                ref={buttonRef}
                variant={ButtonVariant.Invisible}
                size={ButtonSize.Small}
                aria-label="Filter the tables"
                aria-expanded={false}
                data-testid="catalog-filter-button"
                onClick={() => setExpanded(true)}
            >
                <SearchIcon size={16} />
            </IconButton>
        );
    }
    return (
        <TextInput
            className={styles.filter}
            autoFocus
            leadingVisual={SearchIcon}
            placeholder={`Filter ${tableCount.toLocaleString()} ${tableCount === 1 ? 'table' : 'tables'}`}
            aria-label="Filter the tables"
            data-testid="catalog-filter-input"
            value={filter}
            onChange={event => onFilter(event.currentTarget.value)}
            onBlur={() => { if (filter === '') setExpanded(false); }}
            onKeyDown={event => { if (event.key === 'Escape') close(); }}
            trailingAction={(
                <TextInputAction aria-label="Close the filter" aria-labelledby="" data-testid="catalog-filter-close" onClick={close}>
                    <XIcon />
                </TextInputAction>
            )}
        />
    );
}

interface CatalogRowsProps {
    rows: CatalogRow[];
    selectedKey: string | null;
    onClick: (row: CatalogRow) => void;
}

function CatalogRowView(props: RowComponentProps<CatalogRowsProps>): React.ReactElement {
    const row = props.rows[props.index];
    if (row == null) return <div style={props.style} />;
    const Icon = ROW_ICONS[row.kind];
    const isTable = row.kind === 'table';
    const selected = row.key === props.selectedKey;
    const style = {
        ...props.style,
        paddingTop: props.index === 0 ? EDGE_PADDING : 0,
        paddingBottom: props.index === props.rows.length - 1 ? EDGE_PADDING : 0,
    };
    return (
        <div style={style} className={styles.catalog_row}>
            <TreeEntry
                className={styles.catalog_entry}
                depth={row.depth}
                icon={<Icon size={14} />}
                expanded={isTable ? undefined : row.expanded}
                selected={selected}
                aria-current={selected ? 'true' : undefined}
                data-testid={`catalog-${row.kind}`}
                label={<span className={styles.catalog_name} title={row.name}>{row.name}</span>}
                onClick={() => props.onClick(row)}
            >
                <span className={styles.catalog_count}>
                    {row.count.toLocaleString()}{isTable && (row.count === 1 ? ' col' : ' cols')}
                </span>
            </TreeEntry>
        </div>
    );
}
