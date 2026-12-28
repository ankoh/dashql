import * as React from 'react';
import type * as core from '@akohn/dashql';
import { List, type RowComponentProps, useListRef } from 'react-window';

import { useObservedSize } from '@akohn/dashql-react/components/size_observer';
import { DatabaseIcon, FileDirectoryIcon, SearchIcon, TableIcon } from '@akohn/dashql-react/components/symbol_icon';
import { TextInput } from '@akohn/dashql-react/components/text_input';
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
    onSelect: (relation: RelationNames) => void;
    /// What an empty catalog shows
    empty: React.ReactNode;
}

/// The catalog of a connection: a tree of its databases, schemas and tables with a filter. The columns of a table show
/// next to it, the tree only counts them.
export function CatalogCard(props: Props): React.ReactElement {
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
    const rowHeight = useMediaQuery('(pointer: coarse)') ? TOUCH_ROW_HEIGHT : ROW_HEIGHT;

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
            if (row.relation != null) props.onSelect(row.relation);
            else setToggled(current => new Map(current).set(toggleKey(row.key), !row.expanded));
        },
    };
    return (
        <section className={classNames(styles.card, styles.catalog_card)} aria-label="Catalog" data-testid="connection-catalog">
            <h2 className={styles.card_header}>Catalog</h2>
            <TextInput
                className={styles.filter}
                block
                type="search"
                leadingVisual={SearchIcon}
                placeholder={`Filter ${props.tableCount.toLocaleString()} ${props.tableCount === 1 ? 'table' : 'tables'}`}
                aria-label="Filter the tables"
                value={props.filter}
                onChange={event => props.onFilter(event.currentTarget.value)}
            />
            {/* The card grows with the rows, the stylesheet limits it to the height of the stage */}
            <div ref={containerRef} className={styles.catalog_rows} style={rows.length === 0 ? undefined : { height: rows.length * rowHeight }}>
                {rows.length === 0
                    ? <div className={styles.notice}>{filtered ? 'No table matches the filter' : props.empty}</div>
                    : <>
                        <List
                            listRef={listRef}
                            style={{ width: size?.width ?? 200, height: size?.height ?? 200 }}
                            rowCount={rows.length}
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
    return (
        <div style={props.style} className={styles.catalog_row}>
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
