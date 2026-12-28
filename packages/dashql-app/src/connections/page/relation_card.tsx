import * as React from 'react';
import type * as core from '@akohn/dashql';

import { ButtonSize, ButtonVariant } from '@akohn/dashql-react/components/button';
import { CopyToClipboardButton } from '@akohn/dashql-react/components/clipboard';
import { TableIcon } from '@akohn/dashql-react/components/symbol_icon';
import { classNames } from '@akohn/dashql-react/dom/classnames';
import * as styles from './connections_page.module.css';

interface Props {
    relation: core.RelationDescriptionView;
    /// The preview of the rows below the columns
    preview: React.ReactNode;
}

/// A relation of a catalog: its name, its columns with their types, and the preview of its rows
export function RelationCard(props: Props): React.ReactElement {
    const { relation } = props;
    return (
        <section className={classNames(styles.card, styles.relation_card)} aria-label={relation.qualifiedName} data-testid="connection-relation">
            <header className={styles.card_header}>
                <TableIcon size={16} />
                <h2 className={styles.relation_name} title={relation.qualifiedName}>{relation.qualifiedName}</h2>
                <CopyToClipboardButton
                    variant={ButtonVariant.Invisible}
                    size={ButtonSize.Small}
                    value={relation.qualifiedName}
                    logContext="connection_relation"
                    aria-label="Copy the name"
                    aria-labelledby=""
                />
            </header>
            <div className={styles.columns}>
                <h3 className={styles.section_label}>Columns · {relation.columns.length.toLocaleString()}</h3>
                <ul className={styles.column_list} aria-label="Columns">
                    {relation.columns.map((column, i) => (
                        <li key={i} className={styles.column} data-testid="connection-relation-column">
                            <span className={styles.column_name} title={column.name}>{column.name}</span>
                            <span className={styles.column_type} title={column.type ?? undefined}>{column.type}</span>
                        </li>
                    ))}
                </ul>
            </div>
            {props.preview}
        </section>
    );
}
