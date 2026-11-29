import * as React from 'react';
import { isMacDesktopHost } from '@akohn/dashql-react/dom/app_host';

import { useAppConfig } from '../config/app_config.js';
import type { AppSettings, WindowLayout } from '../config/app_settings.js';
import * as styles from './window_layout.module.css';

/// The window layout of the settings. The former switch of the macOS layout reads as the macOS layout.
export function windowLayoutOfSettings(settings: AppSettings | undefined): WindowLayout | null {
    return settings?.windowLayout ?? (settings?.macWindowLayout === true ? 'mac' : null);
}

/// The window that the app is laid out for: the desktop app on macOS with the traffic lights in the top left corner,
/// else the Window Layout of the settings, which shows the layout of a host in the browser. Null for the plain window.
export function useWindowLayout(): WindowLayout | null {
    const config = useAppConfig();
    if (isMacDesktopHost()) return 'mac';
    return windowLayoutOfSettings(config?.settings);
}

/// Stand-ins for the status bar and the home indicator of an iPhone in the browser. The safe areas of the window
/// (`--safe_area_*` of tokens.css) take the sizes of the iPhone while they show, so the page keeps clear of them as on
/// the phone. The width of the phone comes from the window, e.g. the device mode of the developer tools.
export function IPhoneStandIns(): React.ReactElement {
    React.useLayoutEffect(() => {
        const root = document.documentElement;
        root.dataset.windowLayout = 'iphone';
        return () => {
            delete root.dataset.windowLayout;
        };
    }, []);
    return (
        <>
            <div className={styles.status_bar} aria-hidden="true">
                <span className={styles.clock}>9:41</span>
                <span className={styles.island} />
                <span className={styles.indicators}>
                    <span className={styles.signal}>
                        <span />
                        <span />
                        <span />
                        <span />
                    </span>
                    <span className={styles.battery} />
                </span>
            </div>
            <div className={styles.home_indicator} aria-hidden="true" />
        </>
    );
}
