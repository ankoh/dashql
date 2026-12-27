import * as React from 'react';

import { Button, ButtonVariant } from '@akohn/dashql-react/components/button';
import { Overlay, OverlaySize } from '@akohn/dashql-react/components/overlay';
import * as styles from '../workbook/persistence/workbook_import_conflict_dialog.module.css';

/// A choice of a question, the button of the primary one stands out
export interface DriveChoice {
    id: string;
    label: string;
    primary?: boolean;
}

/// What the dialog shows: a question, or a step that runs and has no choices
export interface DriveDialogState {
    title: string;
    text: string;
    choices: DriveChoice[];
    /// The label of the button that ends the flow
    cancelLabel?: string;
}

interface Props {
    state: DriveDialogState;
    onChoose: (id: string) => void;
    onCancel: () => void;
}

/// The dialog of opening and saving a workbook in a drive
export function DriveDialog({ state, onChoose, onCancel }: Props): React.ReactElement {
    const titleId = React.useId();
    const textId = React.useId();
    const dialogRef = React.useRef<HTMLElement>(null);
    // A click next to the dialog doesn't end an upload or drop a question
    const ignore = React.useCallback(() => {}, []);
    return (
        <Overlay centered width={OverlaySize.L} onEscape={onCancel} onClickOutside={ignore} initialFocusRef={dialogRef}>
            <section
                ref={dialogRef}
                className={styles.dialog}
                data-testid="drive-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                aria-describedby={textId}
                aria-busy={state.choices.length === 0}
                tabIndex={-1}
            >
                <header className={styles.header}>
                    <h2 id={titleId}>{state.title}</h2>
                </header>
                <div className={styles.body}>
                    <p id={textId} className={styles.description}>{state.text}</p>
                </div>
                <footer className={styles.actions}>
                    <Button onClick={onCancel}>{state.cancelLabel ?? 'Cancel'}</Button>
                    {state.choices.map(choice => (
                        <Button key={choice.id} data-choice={choice.id} variant={choice.primary ? ButtonVariant.Primary : ButtonVariant.Default} onClick={() => onChoose(choice.id)}>
                            {choice.label}
                        </Button>
                    ))}
                </footer>
            </section>
        </Overlay>
    );
}
