import * as React from 'react';
import { isMacDesktopHost, isPhone } from '@akohn/dashql-react/dom/app_host';

import { useAppConfig } from '../config/app_config.js';
import type { AppSettings, Device } from '../config/app_settings.js';
import * as styles from './window_layout.module.css';

/// The device of the settings, null to follow the environment. The former window layouts read as the devices that
/// they showed, the former switch of the macOS layout as macOS.
export function deviceOfSettings(settings: AppSettings | undefined): Device | null {
    if (settings?.device != null) return settings.device;
    if (settings?.windowLayout === 'iphone') return 'phone';
    if (settings?.windowLayout === 'mac' || settings?.macWindowLayout === true) return 'mac';
    return null;
}

/// The device that the app runs on: the desktop app on macOS, a smartphone, else a desktop
export function deviceOfEnvironment(): Device {
    if (isMacDesktopHost()) return 'mac';
    return isPhone() ? 'phone' : 'desktop';
}

/// The device that the app is laid out for: the one of the settings, else the one that it runs on. The browser shows
/// stand-ins for the chrome of a device that it is not (DeviceStandIns).
export function useDevice(): Device {
    const config = useAppConfig();
    return deviceOfSettings(config?.settings) ?? deviceOfEnvironment();
}

/// Does the window have the traffic lights of macOS? The window of the desktop app on macOS keeps them whatever the
/// device of the settings.
export function useMacWindow(): boolean {
    return useDevice() === 'mac' || isMacDesktopHost();
}

/// Stand-ins for the chrome of the device of the settings when the browser is not that device: the traffic lights of
/// the macOS window, or the status bar and the home indicator of an iPhone. They show over every page, the setup pages
/// as well.
export function DeviceStandIns(): React.ReactElement | null {
    const device = useDevice();
    if (device === 'mac' && !isMacDesktopHost()) return <TrafficLights />;
    if (device === 'phone' && !isPhone()) return <IPhoneStandIns />;
    return null;
}

/// Stand-ins for the traffic lights of the macOS window
function TrafficLights(): React.ReactElement {
    return (
        <div className={styles.traffic_lights} aria-hidden="true">
            <span className={styles.traffic_light_close} />
            <span className={styles.traffic_light_minimize} />
            <span className={styles.traffic_light_zoom} />
        </div>
    );
}

/// The symbol of the device, for the client and the local workbooks: a phone or a desktop
export function useDeviceSymbol(): string {
    return useDevice() === 'phone' ? 'device_mobile_16' : 'device_desktop_24';
}

/// Stand-ins for the status bar and the home indicator of an iPhone in the browser. The safe areas of the window
/// (`--safe_area_*` of tokens.css) take the sizes of the iPhone while they show, so the page keeps clear of them as on
/// the phone. The width of the phone comes from the window, e.g. the device mode of the developer tools.
export function IPhoneStandIns(): React.ReactElement {
    React.useLayoutEffect(() => {
        const root = document.documentElement;
        root.dataset.device = 'phone';
        return () => {
            delete root.dataset.device;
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
