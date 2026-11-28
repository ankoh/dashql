import { isDesktopHost } from '@akohn/dashql-react/dom/app_host';

/// Does the app run in the desktop app on macOS? The window inlays the traffic lights into the app there.
export const isMacDesktopHost = (): boolean => isDesktopHost() && /Mac/.test(navigator.userAgent);
