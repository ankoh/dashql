/// A window that the browser lays out the app for, to check the layout without the host: the desktop app on macOS
/// with the traffic lights, or an iPhone with its status bar and home indicator (app/window_layout.tsx)
export type WindowLayout = 'mac' | 'iphone';

/// The settings of the app, saved with the app (storage/storage_backend.ts) and read by app_config.tsx
export interface AppSettings {
    pauseAfterAppSetup?: boolean;
    enableTableColumnPlots?: boolean;
    experimental_file_attachments?: boolean;
    /// Run the embedded HyperDB on its experimental wasm backend, applied by a restart of the app.
    /// A hyperdb-wasm without the backend starts on the default backend.
    experimental_wasm_backend?: boolean;
    /// Lay out the app for the window of a host in the browser, the browser window if unset
    windowLayout?: WindowLayout;
    /// The former switch of the macOS window layout, read as `windowLayout: 'mac'` until the window layout is set
    macWindowLayout?: boolean;
    /// Show the labels of the buttons in a wide rail on the left
    navRailWide?: boolean;
    /// Hide the workbench of the workbook page, its workbooks and connections
    workbenchHidden?: boolean;
    scriptDebugMode?: boolean;
    formattingDebugMode?: boolean;
    keywordCase?: 'lower' | 'upper';
    /// Force the OAuth identity provider to re-prompt for login instead of silently reusing an
    /// existing browser session. Adds `prompt=login` to the authorization request.
    forceReLogin?: boolean;
    /// Enable the clouds: the Clouds of the sidebar, Use as Cloud of the connections, publishing, the cloud links.
    /// Off when unset, the app then leaves the cloud connections alone and keeps their list (docs/design/cloud.md)
    cloudEnabled?: boolean;
    /// The connections that are clouds, each keeps the workbooks that the user publishes to it in its tables
    /// (docs/design/cloud.md)
    cloudConnectionIds?: string[];
    minLogLevel?: number;
    /// The id of the app flavor, the flavor query parameter of the url wins
    flavor?: string;
    /// The color scheme of the app, the one of the OS if unset
    colorScheme?: 'light' | 'dark';
}
