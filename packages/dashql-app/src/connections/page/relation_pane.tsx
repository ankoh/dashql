import * as React from 'react';
import type * as core from '@akohn/dashql';

import { ButtonSize, ButtonVariant } from '@akohn/dashql-react/components/button';
import { CopyToClipboardButton } from '@akohn/dashql-react/components/clipboard';
import { classNames } from '@akohn/dashql-react/dom/classnames';
import * as styles from './connections_page.module.css';

interface Props {
    relation: core.RelationDescriptionView;
    /// The sample of the rows, below the columns
    sample: React.ReactNode;
}

/// A relation of a catalog: its name, its columns with their types and if they can be null, and the sample of its rows
export function RelationPane(props: Props): React.ReactElement {
    const { relation } = props;
    // Some connections don't tell which columns can be null, e.g. Salesforce
    const showNullable = relation.columns.some(column => column.nullable != null);
    return (
        <section className={classNames(styles.pane, styles.relation_pane)} aria-label={relation.qualifiedName} data-testid="connection-relation">
            <header className={styles.relation_header}>
                <h2 className={styles.relation_name} title={relation.qualifiedName}>
                    {relation.nameParts.map((part, i) => (
                        <React.Fragment key={i}>
                            {i > 0 && <span className={styles.relation_name_dot}>.</span>}
                            <span className={i < relation.nameParts.length - 1 ? styles.relation_name_scope : undefined}>{part}</span>
                        </React.Fragment>
                    ))}
                </h2>
                <CopyToClipboardButton
                    variant={ButtonVariant.Invisible}
                    size={ButtonSize.Small}
                    value={relation.qualifiedName}
                    logContext="connection_relation"
                    aria-label="Copy the name"
                    aria-labelledby=""
                />
            </header>
            <section className={styles.box} aria-label="Columns">
                <header className={styles.box_header}>
                    <h3 className={styles.box_title}>Columns</h3>
                    <span className={styles.box_count}>{relation.columns.length.toLocaleString()}</span>
                </header>
                <table className={styles.column_table}>
                    <thead>
                        <tr>
                            <th scope="col">Column</th>
                            <th scope="col">Type</th>
                            {showNullable && <th scope="col" className={styles.column_nullable}>Nullable</th>}
                        </tr>
                    </thead>
                    <tbody>
                        {relation.columns.map((column, i) => (
                            <tr key={i} data-testid="connection-relation-column">
                                <td className={styles.column_name} title={column.name}>{column.name}</td>
                                <td className={styles.column_type} title={column.type}>{column.type}</td>
                                {showNullable && <td className={styles.column_nullable}>{column.nullable?.toString()}</td>}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </section>
            {props.sample}
        </section>
    );
}
