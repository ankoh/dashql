import * as arrow from 'apache-arrow';
import * as React from 'react';
import * as styles from './data_table.module.css';

import type { CellComponentProps } from 'react-window';

import { isArrowListType } from '@akohn/dashql/platform/compute/arrow_formatter';
import type { ComputationColumnGroup } from '@akohn/dashql';
import { DataTableLayout } from './data_table_layout.js';
import type { DataTableWindow } from './data_table_window.js';
import { Tag } from '../tag.js';
import { peekFormat } from './format_peek.js';
import { CellHover, HoveredCellStore, useCellHover } from './hovered_cell.js';

/// ---------------------------------------------------------------------------
/// Data Cell
/// ---------------------------------------------------------------------------

/// Cells are at most a few hundred pixels wide but text values can be megabytes large.
/// Render only a prefix, laying out the full text is what makes large cells slow.
const MAX_CELL_TEXT_LENGTH = 256;

function truncateCellText(text: string): string {
    return text.length > MAX_CELL_TEXT_LENGTH ? `${text.slice(0, MAX_CELL_TEXT_LENGTH)}…` : text;
}

export interface DataCellData {
    columnGroups: ComputationColumnGroup[];
    hoveredCell: HoveredCellStore;
    gridLayout: DataTableLayout;
    hideRowHeader: boolean;
    /// The rows that the grid read, a row outside of it renders a placeholder until the next window holds it
    window: DataTableWindow | null;
    /// Did the read of the rendered rows fail? Their cells stay empty instead of loading, the grid says why.
    rowsFailed: boolean;
    rightmostVisibleColumn: number;
    matchingRows: ReadonlyMap<number, number[]> | null;
    searchColumnIndexByGroup: ReadonlyMap<number, number>;
    onMouseEnter: (event: React.PointerEvent<HTMLDivElement>) => void;
    onMouseLeave: (event: React.PointerEvent<HTMLDivElement>) => void;
    onClick: (event: React.MouseEvent<HTMLDivElement>) => void;
    /// A click on the number of a row opens the detail of the row
    onClickRowHeader: (event: React.MouseEvent<HTMLDivElement>) => void;
}

/// The period of the pulse of a loading cell in milliseconds, the period of `data_cell_skeleton_pulse`
const SKELETON_PULSE_MS = 1600;

/// The width of the bar of a loading cell in percent of the cell, varied by row and column like text of varied length
function skeletonWidth(row: number, column: number): number {
    return 35 + ((row * 7 + column * 13) % 5) * 10;
}

export function DataCell(props: CellComponentProps<DataCellData>): React.ReactElement | null {
    const inLayout = props.columnIndex < props.gridLayout.arrowFieldByColumnIndex.length;
    const isHiddenRowHeader = props.columnIndex === 0 && props.hideRowHeader;
    const fieldId = inLayout ? props.gridLayout.arrowFieldByColumnIndex[props.columnIndex] : -1;

    // The row of the window and the row of the result that it shows, -1 for a row that the window doesn't hold
    const rowWindow = props.window;
    const windowRow = rowWindow == null ? -1 : props.rowIndex - rowWindow.offset;
    const loaded = rowWindow != null && windowRow >= 0 && windowRow < rowWindow.table.numRows;
    const dataRow = loaded ? rowWindow.dataRows[windowRow] : -1;

    // Subscribe to the hovered cell, only the previous and the next hovered row re-render
    const hover = useCellHover(props.hoveredCell, (inLayout && !isHiddenRowHeader && loaded) ? dataRow : -1, fieldId);

    // Format the value and peek into text values only when the value changes
    const formatted = (inLayout && !isHiddenRowHeader && loaded)
        ? rowWindow.formatter.getValue(windowRow, fieldId)
        : null;
    const peekText = inLayout && props.columnIndex !== 0 && props.gridLayout.isTextColumn[props.columnIndex] === 1;
    const peekedFormat = React.useMemo(() => peekText ? peekFormat(formatted) : null, [peekText, formatted]);

    if (!inLayout) {
        return <div style={props.style} />;
    }
    if (isHiddenRowHeader) {
        return null;
    }

    // A row that the window doesn't hold yet: a bar in place of the value while a read loads it. The pulses of the bars
    // of all cells follow one clock, a cell that mounts later joins the pulse where the others are.
    if (!loaded) {
        return (
            <div
                className={props.columnIndex == 0 ? styles.row_header_cell : styles.data_cell}
                style={props.style}
                data-table-col={fieldId}
                data-visible-row={props.rowIndex}
                data-loading={props.rowsFailed ? undefined : 'true'}
            >
                {!props.rowsFailed && (
                    <span className={styles.data_cell_skeleton}>
                        <span
                            className={styles.data_cell_skeleton_bar}
                            style={{
                                width: `${skeletonWidth(props.rowIndex, props.columnIndex)}%`,
                                animationDelay: `${-(performance.now() % SKELETON_PULSE_MS)}ms`,
                            }}
                        />
                    </span>
                )}
            </div>
        );
    }
    const isRowHovered = hover !== CellHover.None;

    if (props.columnIndex == 0) {
        // Row number column - inline class computation to avoid object allocation
        const className = isRowHovered
            ? `${styles.row_header_cell} ${styles.data_cell_focused_secondary}`
            : styles.row_header_cell;
        return (
            <div className={className} style={props.style} data-visible-row={props.rowIndex} data-testid="data-table-row-number"
                title="Show the fields of the row" onClick={props.onClickRowHeader}>
                {formatted ?? ""}
            </div>
        );
    } else {
        // Compute class name inline to avoid object allocation in classNames()
        const isNull = formatted == null;
        const displayText = isNull ? null : truncateCellText(formatted);
        const isRightmost = props.columnIndex === props.rightmostVisibleColumn;
        const searchColumnIndex = props.searchColumnIndexByGroup.get(
            props.gridLayout.columnGroupByColumnIndex[props.columnIndex],
        );
        const isSearchMatch = searchColumnIndex != null
            && props.matchingRows?.get(dataRow + 1)?.includes(searchColumnIndex) === true;

        // Build class string directly - avoids object creation and iteration
        let className: string;
        if (isNull) {
            className = `${styles.data_cell} ${styles.data_cell_null}`;
        } else {
            className = styles.data_cell;
        }
        if (isRowHovered) {
            className += hover === CellHover.Primary
                ? ` ${styles.data_cell_focused_primary}`
                : ` ${styles.data_cell_focused_secondary}`;
        }
        if (isRightmost) {
            className += ` ${styles.data_cell_rightmost}`;
        }
        if (isSearchMatch) {
            className += ` ${styles.data_cell_search_match}`;
        }

        const field = rowWindow.table.schema.fields[fieldId];
        const canOpenDetail = field.type.typeId === arrow.Type.Utf8
            || field.type.typeId === arrow.Type.LargeUtf8
            || isArrowListType(field.type)
            || field.type.typeId === arrow.Type.Struct;
        const hint = !isNull && isArrowListType(field.type)
            ? 'array'
            : (!isNull && field.type.typeId === arrow.Type.Struct
                ? 'struct'
                : peekedFormat);

        return (
            <div
                className={className}
                style={props.style}
                role="gridcell"
                aria-label={isSearchMatch
                    ? `${isNull ? 'NULL' : displayText}${hint == null ? '' : `, ${hint}`}, search match`
                    : undefined}
                tabIndex={canOpenDetail ? 0 : -1}
                data-table-col={fieldId}
                data-table-row={dataRow}
                data-visible-row={props.rowIndex}
                onMouseEnter={props.onMouseEnter}
                onMouseLeave={props.onMouseLeave}
                onClick={props.onClick}
                onKeyDown={event => {
                    if (canOpenDetail && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault();
                        event.currentTarget.click();
                    }
                }}
            >
                {hint != null ? (
                    <>
                        <span className={styles.data_cell_text}>{displayText}</span>
                        <Tag className={styles.format_bean}>{hint}</Tag>
                    </>
                ) : (
                    isNull ? "NULL" : displayText
                )}
            </div>
        );
    }
}
