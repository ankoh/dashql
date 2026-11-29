/// The device that the app is laid out for (app/window_layout.tsx): a desktop, the desktop app on macOS with the
/// traffic lights, or a smartphone with the status bar and the home indicator of an iPhone. The browser shows the chrome
/// of a device that it is not, to check the layout without the device.
export type Device = 'desktop' | 'mac' | 'phone';

/// The settings of the app, saved with the app (storage/storage_backend.ts) and read by app_config.tsx
export interface AppSettings {
    pauseAfterAppSetup?: boolean;
    enableTableColumnPlots?: boolean;
    experimental_file_attachments?: boolean;
    /// Run the embedded HyperDB on its experimental wasm backend, applied by a restart of the app.
    /// A hyperdb-wasm without the backend starts on the default backend.
    experimental_wasm_backend?: boolean;
    /// Lay out the app for a device, the one that it runs on if unset
    device?: Device;
    /// The former window layout, read as the device until the device is set: `mac` as `mac`, `iphone` as `phone`
    windowLayout?: 'mac' | 'iphone';
    /// The former switch of the macOS window layout, read as the device `mac` until the device is set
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
