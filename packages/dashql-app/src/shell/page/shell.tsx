import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';

import { LoggerProvider } from '../../host/logger_provider.js';
import { EmbeddedDatabaseProvider, useEmbeddedDatabaseSetup } from '../../host/embedded_database_provider.js';
import { GitHubTheme } from '../../styles/github_theme.js';
import { LoggerToast } from '../../diagnostics/logger_toast.js';
import { ShellErrorBoundary } from './shell_error_boundary.js';
import { ShellNavBar } from './shell_navbar.js';
import { ShellPage } from './shell_page.js';
import { ShellQueryHistoryProvider } from './shell_query_history.js';
import { shellChannelConnector } from './shell_connection.js';
import { StandaloneRuntime } from '../../host/standalone_runtime.js';
import { DashQLCoreProvider } from '../../host/core_provider.js';
import { AppConfigProvider } from '../../config/app_config.js';
import { PlatformEventListenerProvider } from '../../host/events/event_listener_provider.js';
import { HttpClientProvider } from '../../host/http/http_client_provider.js';
import { padToVisualViewport } from '../../app/viewport_keyboard.js';
import * as styles from './shell.module.css';

import '@akohn/dashql-react/fonts/fonts.css';
import '@akohn/dashql-react/styles/colors.css';
import '@akohn/dashql-react/styles/tokens.css';
import '../../styles/globals.css';

/// The runtime of the shell, its connection to the embedded Hyper of the page follows the statements of the shell
const ShellRuntime = (props: { children?: React.ReactNode }) => {
    const setupEmbeddedDatabase = useEmbeddedDatabaseSetup();
    const [channels] = React.useState(() => shellChannelConnector(setupEmbeddedDatabase));
    return <StandaloneRuntime channels={channels}>{props.children}</StandaloneRuntime>;
};

export const Shell: React.FC = () => {
    const [engineVersion, setEngineVersion] = React.useState<string | null>(null);
    const [shellGeneration, setShellGeneration] = React.useState(0);
    // The providers mount the root once they are ready
    const [root, setRoot] = React.useState<HTMLDivElement | null>(null);
    // The shell fills the whole window, its background goes on behind what Safari of iOS draws over the page while the
    // prompt and the keys stay visible
    React.useEffect(() => root == null ? undefined : padToVisualViewport(window, root), [root]);

    // A file dropped on the page doesn't open in place of the shell
    React.useEffect(() => {
        const ignore = (event: DragEvent) => event.preventDefault();
        window.addEventListener('dragover', ignore);
        window.addEventListener('drop', ignore);
        return () => {
            window.removeEventListener('dragover', ignore);
            window.removeEventListener('drop', ignore);
        };
    }, []);
    const resetShell = () => {
        setEngineVersion(null);
        setShellGeneration(generation => generation + 1);
    };

    return (
        <BrowserRouter>
            <LoggerProvider>
                <ShellErrorBoundary>
                    <LoggerToast />
                    <AppConfigProvider>
                        <PlatformEventListenerProvider>
                            <HttpClientProvider>
                                <EmbeddedDatabaseProvider>
                                    <GitHubTheme>
                                        <DashQLCoreProvider>
                                            <ShellRuntime>
                                                <ShellQueryHistoryProvider key={shellGeneration}>
                                                    <div ref={setRoot} className={styles.root}>
                                                        <ShellNavBar
                                                            engineVersion={engineVersion}
                                                            onReset={resetShell}
                                                        />
                                                        <ShellPage onEngineVersion={setEngineVersion} />
                                                    </div>
                                                </ShellQueryHistoryProvider>
                                            </ShellRuntime>
                                        </DashQLCoreProvider>
                                    </GitHubTheme>
                                </EmbeddedDatabaseProvider>
                            </HttpClientProvider>
                        </PlatformEventListenerProvider>
                    </AppConfigProvider>
                </ShellErrorBoundary>
            </LoggerProvider>
        </BrowserRouter>
    );
};

const element = document.getElementById('root');
createRoot(element!).render(<React.StrictMode>
    <Shell />
</React.StrictMode>);
