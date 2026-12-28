import * as React from 'react';
import type * as core from '@akohn/dashql';

import { ButtonSize, ButtonVariant } from '@akohn/dashql-react/components/button';
import { CopyToClipboardButton } from '@akohn/dashql-react/components/clipboard';
import { classNames } from '@akohn/dashql-react/dom/classnames';
import * as styles from './connections_page.module.css';

interface Props {
    relation: core.RelationDescriptionView;
    /// The button that previews the rows, at the end of the header
    preview: React.ReactNode;
}

/// A relation of a catalog: its name, the button that previews its rows, and its columns with their types
export function RelationPane(props: Props): React.ReactElement {
    const { relation } = props;
    return (
        <section className={classNames(styles.pane, styles.relation_pane)} aria-label={relation.qualifiedName} data-testid="connection-relation">
            <header className={styles.pane_header}>
                <span>Table</span>
                <h2 className={styles.relation_name} title={relation.qualifiedName}>{relation.qualifiedName}</h2>
                <CopyToClipboardButton
                    variant={ButtonVariant.Invisible}
                    size={ButtonSize.Small}
                    value={relation.qualifiedName}
                    logContext="connection_relation"
                    aria-label="Copy the name"
                    aria-labelledby=""
                />
                {props.preview}
            </header>
            <table className={styles.column_table}>
                <thead>
                    <tr>
                        <th scope="col">Column</th>
                        <th scope="col">Type</th>
                    </tr>
                </thead>
                <tbody>
                    {relation.columns.map((column, i) => (
                        <tr key={i} data-testid="connection-relation-column">
                            <td className={styles.column_name} title={column.name}>{column.name}</td>
                            <td className={styles.column_type} title={column.type ?? undefined}>{column.type}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </section>
    );
}
