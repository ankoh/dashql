import * as React from 'react';

import * as ActionList from '@akohn/dashql-react/components/action_list';
import { AnchoredOverlay } from '@akohn/dashql-react/components/anchored_overlay';
import { CheckIcon, TriangleDownIcon } from '@akohn/dashql-react/components/symbol_icon';
import { AnchorAlignment, AnchorSide } from '@akohn/dashql-react/dom/anchored_position';
import { workbookInputControl, type WorkbookInput } from '@akohn/dashql/platform/workbook/workbook_inputs';
import { READ_ONLY_TITLE, WorkbookInputCard } from './workbook_input_card.js';
import { useWorkbookReadOnly } from '../workbook_read_only.js';
import { isTimeControl, timeInputLabel, workbookInputPresets } from './workbook_input_presets.js';

import * as styles from './workbook_inputs.module.css';

interface Props {
    input: WorkbookInput;
    /// The literal of a value of the control in the Hyper dialect, or the problem with the value
    literalOf: (input: WorkbookInput, value: string) => { literal: string } | { error: string };
    /// Write the literal and run the scripts that use the input
    onCommit: (name: string, literal: string) => void;
    /// Do the scripts of the input run?
    busy?: boolean;
}

/// An input in the filter row of the feed, the dashboard and the prompt. A time input is a button that opens its
/// presets, the other inputs edit their value in place.
export function WorkbookInputFilter(props: Props): React.ReactElement {
    return isTimeControl(workbookInputControl(props.input.type)) ? <TimeFilter {...props} /> : <WorkbookInputCard {...props} />;
}

/// A time input: the name and the value on a button, the presets in a list below it. The button of a read-only
/// workbook is disabled.
function TimeFilter(props: Props): React.ReactElement {
    const { input } = props;
    const readOnly = useWorkbookReadOnly();
    const [open, setOpen] = React.useState(false);
    const triggerRef = React.useRef<HTMLButtonElement>(null);
    const panelRef = React.useRef<HTMLDivElement>(null);
    // A value typed in the footer is written when its field loses the focus, the field leaves the focus before the
    // list closes and takes the field with it
    const close = React.useCallback(() => {
        const active = document.activeElement;
        if (active instanceof HTMLElement && panelRef.current?.contains(active)) active.blur();
        setOpen(false);
    }, []);
    const control = workbookInputControl(input.type);
    const unset = input.value == null;
    const value = unset ? 'unset' : timeInputLabel(control, input.value!);
    const title = readOnly ? READ_ONLY_TITLE : input.warnings[0] ?? (unset ? 'The input has no value, the scripts that use it fail' : input.literal ?? undefined);
    return (
        <AnchoredOverlay
            open={open && !readOnly}
            onOpen={() => { if (!readOnly) setOpen(true); }}
            onClose={close}
            side={AnchorSide.OutsideBottom}
            align={AnchorAlignment.Start}
            anchorOffset={4}
            anchorRef={triggerRef}
            returnFocusRef={triggerRef}
            renderAnchor={anchorProps => (
                <button
                    {...anchorProps}
                    ref={triggerRef}
                    type="button"
                    className={styles.filter}
                    data-workbook-input={input.name}
                    data-unset={unset || undefined}
                    data-busy={props.busy || undefined}
                    disabled={readOnly}
                    aria-label={`:${input.name}: ${value}`}
                    title={title}
                >
                    <span className={styles.name}>:{input.name}</span>
                    <span className={styles.filter_value}>{value}</span>
                    <span className={styles.status} aria-hidden="true" />
                    <TriangleDownIcon className={styles.filter_caret} size={16} />
                </button>
            )}
        >
            <div ref={panelRef}>
                <WorkbookInputPresets {...props} onPick={close} />
            </div>
        </AnchoredOverlay>
    );
}

interface PresetsProps extends Props {
    /// A preset was picked, e.g. to close the list
    onPick?: () => void;
}

/// The presets of a time input as rows, the picked one with a check, and the value of the input to edit by hand in the
/// footer. A preset is a value of the control: the core makes its literal like of a typed value, and the input applies
/// it like any other value.
export function WorkbookInputPresets(props: PresetsProps): React.ReactElement {
    const { input, literalOf, onCommit, onPick } = props;
    const control = workbookInputControl(input.type);
    // Relative to the moment the list opens, a day that turns while it shows doesn't move the rows
    const [now] = React.useState(() => new Date());
    const presets = React.useMemo(() => workbookInputPresets(control, now).map(preset => {
        const result = literalOf(input, preset.value);
        return { ...preset, literal: 'literal' in result ? result.literal : null };
    }), [control, now, literalOf, input]);
    return (
        <div className={styles.presets} data-testid="workbook-input-presets">
            <ActionList.List className={styles.preset_list} role="listbox" aria-label={`Presets of :${input.name}`}>
                {presets.map(preset => {
                    const selected = preset.literal != null && preset.literal === input.literal;
                    return (
                        <ActionList.ListItem
                            key={preset.value}
                            className={styles.preset}
                            role="option"
                            selected={selected}
                            disabled={preset.literal == null}
                            data-item={preset.value}
                            title={preset.literal ?? undefined}
                            onClick={() => {
                                onPick?.();
                                if (preset.literal != null && !selected) onCommit(input.name, preset.literal);
                            }}
                        >
                            <ActionList.Leading>
                                {selected ? <CheckIcon className={styles.preset_check} size={16} /> : <span className={styles.preset_check} />}
                            </ActionList.Leading>
                            <span className={styles.preset_label}>{preset.label}</span>
                            <ActionList.Trailing>
                                {preset.detail != null ? <span className={styles.preset_detail}>{preset.detail}</span> : undefined}
                            </ActionList.Trailing>
                        </ActionList.ListItem>
                    );
                })}
            </ActionList.List>
            <div className={styles.presets_custom}>
                <span className={styles.presets_custom_label}>Custom</span>
                <WorkbookInputCard input={input} literalOf={literalOf} onCommit={onCommit} busy={props.busy} variant="block" className={styles.presets_field} />
            </div>
        </div>
    );
}
