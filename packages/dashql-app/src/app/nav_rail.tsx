import * as React from 'react';
import * as styles from './nav_rail.module.css';
import symbols from '@akohn/dashql-svg-symbols';

import { useLocation } from 'react-router-dom';
import { Tooltip } from '@akohn/dashql-react/components/tooltip';
import { isWorkbooksPathname, useRouteContext } from './router.js';
import { WorkbookViewMode, useWorkbookViewMode } from '../workbook/workbook_view_mode.js';
import { classNames } from '@akohn/dashql-react/dom/classnames';
import { useAppConfig, useAppReconfigure } from '../config/app_config.js';

/// Is the pathname a page of the workspace, the workbooks?
export function isWorkspacePath(pathname: string): boolean {
    return pathname === '/' || isWorkbooksPathname(pathname) || pathname.startsWith('/workbooks/');
}

/// Is the rail wide, showing the labels of its buttons? Persisted in the app settings.
export function useNavRailWide(): [boolean, () => void] {
    const config = useAppConfig();
    const reconfigure = useAppReconfigure();
    const wide = config?.settings?.navRailWide ?? false;
    const toggle = React.useCallback(() => {
        reconfigure(value => value == null ? null : {
            ...value,
            settings: { ...value.settings, navRailWide: !value.settings?.navRailWide },
        });
    }, [reconfigure]);
    return [wide, toggle];
}

type NavRailButtonProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
    label: string;
    active?: boolean;
    /// Show the label next to the icon instead of in a tooltip
    wide: boolean;
    ref?: React.Ref<HTMLButtonElement>;
    children: React.ReactNode;
};

/// An icon button of the rail, labeled by a tooltip or, in the wide rail, by its label
export const NavRailButton = ({ label, active, wide, className, children, ...props }: NavRailButtonProps) => {
    const button = (
        <button
            {...props}
            type="button"
            className={classNames(styles.button, className, { [styles.active]: active, [styles.button_wide]: wide })}
            aria-label={props['aria-label'] ?? label}
        >
            {children}
            {wide && <span className={styles.button_label}>{label}</span>}
        </button>
    );
    return wide ? button : <Tooltip type="label" direction="e" text={label}>{button}</Tooltip>;
};

/// An icon of the rail from the svg sprite
const NavRailIcon = (props: { icon: string }) => (
    <svg width="16px" height="16px" aria-hidden="true">
        <use xlinkHref={`${symbols}#${props.icon}`} />
    </svg>
);

/// The pages of the rail: the workspace, while a workbook is open its shell and its agent, and the connections of the app
export const NavRailPages = (props: { wide: boolean }): React.ReactElement => {
    const location = useLocation();
    const { workbookId } = useRouteContext();
    const { mode, setMode } = useWorkbookViewMode();
    const onWorkbookPath = isWorkspacePath(location.pathname);
    const shellActive = onWorkbookPath && mode === WorkbookViewMode.Shell;
    const agentActive = onWorkbookPath && mode === WorkbookViewMode.Agent;
    const workspaceActive = onWorkbookPath && !shellActive && !agentActive;
    const connectionsActive = mode === WorkbookViewMode.Connections;
    return (
        <>
            <NavRailButton label="Workspace" wide={props.wide} active={workspaceActive} aria-current={workspaceActive ? 'page' : undefined} onClick={() => setMode(WorkbookViewMode.Feed)}>
                <NavRailIcon icon="compose_24" />
            </NavRailButton>
            {workbookId != null && (
                <>
                    <NavRailButton label="Shell" wide={props.wide} active={shellActive} aria-current={shellActive ? 'page' : undefined} onClick={() => setMode(WorkbookViewMode.Shell)}>
                        <NavRailIcon icon="command_palette_24" />
                    </NavRailButton>
                    <NavRailButton label="Agent" wide={props.wide} active={agentActive} aria-current={agentActive ? 'page' : undefined} onClick={() => setMode(WorkbookViewMode.Agent)}>
                        <NavRailIcon icon="sparkle_24" />
                    </NavRailButton>
                </>
            )}
            <NavRailButton label="Connections" wide={props.wide} active={connectionsActive} aria-current={connectionsActive ? 'page' : undefined} onClick={() => setMode(WorkbookViewMode.Connections)}>
                <NavRailIcon icon="database" />
            </NavRailButton>
        </>
    );
};

/// The rail left of the page card that switches between the pages of the app.
/// The shell and the agent are pages of the rail although they belong to the current workbook.
/// The button at the bottom widens the rail to show the labels of the buttons.
export const NavRail = (): React.ReactElement => {
    const [wide, toggleWide] = useNavRailWide();
    return (
        // Electron excludes the buttons via the global no-drag rules
        <nav className={classNames(styles.rail, { [styles.rail_wide]: wide })} aria-label="Areas" data-electron-drag-region>
            <div className={styles.group}>
                <NavRailPages wide={wide} />
            </div>
            <div className={styles.group}>
                {/* The octicons show the sidebar on the right, flipped it sits on the left like the rail */}
                <NavRailButton label={wide ? 'Collapse' : 'Expand'} wide={wide} aria-expanded={wide} onClick={toggleWide}>
                    <svg className={styles.icon_flipped} width="16px" height="16px" aria-hidden="true">
                        <use xlinkHref={`${symbols}#${wide ? 'sidebar_collapse_24' : 'sidebar_expand_24'}`} />
                    </svg>
                </NavRailButton>
            </div>
        </nav>
    );
};
