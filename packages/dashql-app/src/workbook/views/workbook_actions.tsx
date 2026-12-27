import * as React from 'react';
import * as styles from './workbook_views_page.module.css';
import * as actionMenuStyles from '../../app/action_menu.module.css';

import * as ActionList from '@akohn/dashql-react/components/action_list';
import { AnchoredOverlay } from '@akohn/dashql-react/components/anchored_overlay';
import { Button, ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { PaperclipIcon, SymbolIcon } from '@akohn/dashql-react/components/symbol_icon';
import { AnchorAlignment, AnchorSide } from '@akohn/dashql-react/dom/anchored_position';
import { classNames } from '@akohn/dashql-react/dom/classnames';
import { ATTACHMENT_EXTENSION } from '@akohn/dashql/platform/storage/storage_backend';
import type { WorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { useAppFlavor } from '../../config/flavor_provider.js';
import { useDrives } from '../../drive/drive_provider.js';
import { WorkbookFileSaveOverlay } from '../persistence/workbook_file_save_overlay.js';

const FileZipIcon = SymbolIcon('file_zip_16');
const DriveIcon = SymbolIcon('drive_16');
const MoreIcon = SymbolIcon('kebab_horizontal');

/// The files that the workbook attaches, picked in the menu
export interface WorkbookAttach {
    /// Does the workbook take attachments now? Its connection reads them.
    enabled: boolean;
    /// Attach the picked files
    attach: (files: File[]) => void;
}

interface Props {
    workbookScripts: WorkbookScripts;
    /// Attach files from the menu, null while attachments are hidden
    attach: WorkbookAttach | null;
}

/// The group of the actions of a workbook in the bar: Save .dashql file and the menu with Save .dashql file, the saves
/// to the drives and Attach Data.
/// The export opens at the button that opened it. The workbook of the greeter has no actions.
export function WorkbookActions(props: Props): React.ReactElement {
    const { workbookScripts, attach } = props;
    const menuTriggerRef = React.useRef<HTMLButtonElement>(null);
    const exportTriggerRef = React.useRef<HTMLButtonElement>(null);
    const attachInputRef = React.useRef<HTMLInputElement>(null);
    const [menuOpen, setMenuOpen] = React.useState(false);
    const [exportOpen, setExportOpen] = React.useState<'button' | 'menu' | null>(null);
    const setExportOverlayOpen = React.useCallback((open: boolean) => setExportOpen(current => open ? current ?? 'button' : null), []);
    const flavor = useAppFlavor();
    const archiveExport = flavor.features.workbookArchiveExport;
    // The DashQL flavor also shows Save .dashql file next to the menu
    const exportButton = archiveExport && flavor.id === 'dashql';
    const drives = useDrives();
    const menuShown = archiveExport || drives.backends.length > 0 || attach != null;
    return (
        <div className={classNames(styles.bar_group, styles.actions_group)} role="group" aria-label="Actions" data-testid="workbook-actions-group">
            {exportButton && (
                <Button ref={exportTriggerRef} size={ButtonSize.Small} variant={ButtonVariant.Invisible} leadingVisual={FileZipIcon} aria-label="Save .dashql file" data-testid="export-workbook" aria-expanded={exportOpen === 'button'} onClick={() => setExportOpen(value => value === 'button' ? null : 'button')}>
                    <span className={styles.action_label}>Save .dashql file</span>
                </Button>
            )}
            {menuShown && (
                <AnchoredOverlay
                    open={menuOpen}
                    onOpen={() => setMenuOpen(true)}
                    onClose={() => setMenuOpen(false)}
                    side={AnchorSide.OutsideBottom}
                    align={AnchorAlignment.End}
                    anchorOffset={4}
                    anchorRef={menuTriggerRef}
                    returnFocusRef={menuTriggerRef}
                    renderAnchor={anchorProps => (
                        <IconButton {...anchorProps} ref={menuTriggerRef} size={ButtonSize.Small} variant={ButtonVariant.Invisible}
                            aria-label="More workbook actions" data-testid="workbook-actions">
                            <MoreIcon size={16} />
                        </IconButton>
                    )}
                >
                    <div className={actionMenuStyles.menu_wide} role="dialog" aria-label="Workbook actions">
                        <ActionList.List aria-label="Workbook actions">
                            {/* The list takes elements only, the fragments wrap the optional items */}
                            <>{archiveExport && (
                                <ActionList.ListItem data-testid="workbook-action" data-action="export" onClick={() => {
                                    setMenuOpen(false);
                                    setExportOpen('menu');
                                }}>
                                    <ActionList.Leading><FileZipIcon size={16} /></ActionList.Leading>
                                    <ActionList.ItemText>Save .dashql file</ActionList.ItemText>
                                </ActionList.ListItem>
                            )}</>
                            <>{drives.backends.map(backend => (
                                <ActionList.ListItem key={backend.id} data-testid="workbook-action" data-action={`save-${backend.id}`} onClick={() => {
                                    setMenuOpen(false);
                                    drives.save(backend, workbookScripts);
                                }}>
                                    <ActionList.Leading><DriveIcon size={16} /></ActionList.Leading>
                                    <ActionList.ItemText>Save to {backend.displayName}</ActionList.ItemText>
                                </ActionList.ListItem>
                            ))}</>
                            <>{attach != null && (
                                <ActionList.ListItem data-testid="workbook-action" data-action="attach" disabled={!attach.enabled} onClick={() => {
                                    setMenuOpen(false);
                                    attachInputRef.current?.click();
                                }}>
                                    <ActionList.Leading><PaperclipIcon size={16} /></ActionList.Leading>
                                    <ActionList.ItemText>Attach Data</ActionList.ItemText>
                                </ActionList.ListItem>
                            )}</>
                        </ActionList.List>
                    </div>
                </AnchoredOverlay>
            )}
            {archiveExport && (
                <WorkbookFileSaveOverlay
                    isOpen={exportOpen != null}
                    setIsOpen={setExportOverlayOpen}
                    anchorRef={exportOpen === 'button' ? exportTriggerRef : menuTriggerRef}
                    workbookScripts={workbookScripts}
                    fileName={workbookScripts.name ?? workbookScripts.workbookMetadata.originalFileName ?? 'workbook'}
                />
            )}
            {attach != null && (
                <input ref={attachInputRef} className={styles.attach_input} type="file" multiple accept={ATTACHMENT_EXTENSION}
                    aria-label="Attach files to the workbook" disabled={!attach.enabled} onChange={event => {
                        const files = event.target.files == null ? [] : Array.from(event.target.files);
                        event.target.value = '';
                        if (files.length > 0) attach.attach(files);
                    }} />
            )}
        </div>
    );
}
