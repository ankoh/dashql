import * as React from 'react';

import * as connectionTypes from '@akohn/dashql-jsonschema/connection.js';

import { useEmbeddedDatabaseSetup } from '../../host/embedded_database_provider.js';
import { LoggableException, stringifyError } from '@akohn/dashql/platform/logger/logger';
import { useHttpClient } from '../../host/http/http_client_provider.js';
import { useLogger } from '../../host/logger_provider.js';
import { useDashQLCoreSetup, useDashQLCoreSetupProgress } from '../../host/core_provider.js';
import { DashQLShell, type DashQLShellCommand } from '../terminal/api.js';
import { ShellView, type ShellViewController } from '../view/shell_view.js';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { ShellQueryResultOverlay } from '../../workbook/shell/shell_query_result_overlay.js';
import { connectEmbeddedSession, type EmbeddedSession } from '@akohn/dashql/runtime/embedded_session';
import { createShellEnvironment } from '../terminal/shell_environment.js';
import { createLoginCommand } from './commands/login.js';
import { SalesforceLoginHistoryStore } from './salesforce_login_history.js';
import { createExamplesCommand } from '../terminal/shell_examples.js';
import { createExtensionCommand } from '../terminal/shell_extensions.js';
import { resolveExtension } from '@akohn/dashql/platform/hyperdb/hyperdb_extensions';
import { ConnectionStatus } from '@akohn/dashql/platform/connections/connection_state';
import type { EmbeddedDatabaseChannel } from '@akohn/dashql/platform/connections/embedded_database_channel';
import { useShellQueryHistory } from './shell_query_history.js';
import { createShellLastCommand } from '../terminal/shell_result.js';
import { ShellFileRegistry } from '../terminal/shell_files.js';
import { useShellFiles } from '../terminal/filesystem_dialog.js';
import { createDialogCommand } from './commands/dialog_command.js';
import { useSalesforceLoginDialog } from './salesforce_login_dialog.js';
import { AppOAuthFlow } from '../../oauth/app_oauth_flow.js';
import { usePlatformEventListener } from '../../host/events/event_listener_provider.js';
import { isNativeHost } from '@akohn/dashql-react/dom/app_host';
import { useAppConfig } from '../../config/app_config.js';
import { getKeywordCase } from '../../workbook/scripts/script_format.js';
import { useShellQueryResult } from './use_shell_query_result.js';
import { useFormatDialog } from './format_dialog.js';
import { usePlanDialog } from './plan_dialog.js';
import { useShareDialog } from './share_dialog.js';
import { useSnippetsDialog } from '../../workbook/snippets/snippets_dialog.js';
import { decodeShareScript, readShareScriptFromLocation } from './shell_share.js';
import { splitShellScript } from '../terminal/shell_script.js';
import { ConnectorType } from '@akohn/dashql/platform/connections/connector_info';
import { getHyperDBWebSupportError } from '@akohn/dashql/platform/hyperdb/hyperdb_web';
import * as styles from './shell_page.module.css';
import { useOwnedValue } from '@akohn/dashql-react/utils/owned';

const LOG_CTX = 'standalone_shell';

interface ShellPageProps {
    onEngineVersion: (version: string) => void;
}

function formatInstantiationProgress(bytesLoaded: number, bytesTotal: number): string {
    if (bytesTotal <= 0) return `Loading ${Math.round(bytesLoaded / 1000)} kB`;
    const blocks = Math.max(0, Math.min(10, Math.floor(bytesLoaded / bytesTotal * 10)));
    return `Loading [${'#'.repeat(blocks)}${'-'.repeat(10 - blocks)}]`;
}

const INSTANTIATING_SHELL = 'Instantiating shell';
const SHELL_GREETER = [
    'HyperDB Web Shell',
    'This is an embedded version of the Hyper Database Engine.',
    'Enter .help for usage hints.',
];

export const ShellPage: React.FC<ShellPageProps> = (props: ShellPageProps) => {
    const logger = useLogger();
    const httpClient = useHttpClient();
    const setupCore = useDashQLCoreSetup();
    const coreProgress = useDashQLCoreSetupProgress();
    const setupEmbeddedDatabase = useEmbeddedDatabaseSetup();
    const shellHistory = useShellQueryHistory();
    const runtime = useRuntime();
    const appEvents = usePlatformEventListener();
    const desktop = isNativeHost();
    const appConfig = useAppConfig();
    const keywordCase = getKeywordCase(appConfig?.settings);
    const hyperDBSupportError = desktop ? null : getHyperDBWebSupportError();
    // The login reads the config when it runs, a config that arrives later must not tear down the shell
    const appConfigRef = React.useRef(appConfig);
    appConfigRef.current = appConfig;
    // The history of the logins, the dialog loads it again when its picker opens
    const [loginHistory] = React.useState(() => new SalesforceLoginHistoryStore());
    const loadHistory = React.useCallback(() => loginHistory.load(), [loginHistory]);
    const deleteHistoryEntry = React.useCallback((organizationId: string) => loginHistory.delete(organizationId), [loginHistory]);
    const { onEngineVersion } = props;
    const { controller: loginDialog, dialog } = useSalesforceLoginDialog({ nativeOAuth: desktop, loadHistory, deleteHistoryEntry });
    const { controller: formatDialog, dialog: formatterDialog } = useFormatDialog();
    const { controller: planDialog, dialog: queryPlanDialog } = usePlanDialog(appEvents);
    const { controller: shareDialog, dialog: shareScriptDialog } = useShareDialog();
    const { controller: snippetsDialog, dialog: snippetsBrowserDialog } = useSnippetsDialog(ConnectorType.HYPER);
    const fileRegistryRef = React.useRef<ShellFileRegistry | null>(null);
    const { command: filesCommand, dialogs: fileDialogs } = useShellFiles(fileRegistryRef);
    const [status, setStatus] = React.useState('Instantiating hyperdb-wasm');
    const [shell, setShell] = React.useState<DashQLShell | null>(null);
    useOwnedValue(shell, current => current.destroy());
    const controllerRef = React.useRef<ShellViewController | null>(null);
    const releaseResult = React.useCallback((queryId: number) => {
        runtime.dispatch({ computation: queryId }, { kind: 'deleteComputation' });
    }, [runtime]);
    const { resultQuery, showResultQuery, closeResultQuery, reopenResultQuery, dropResultQuery } = useShellQueryResult(releaseResult);
    const showResultError = (error: unknown, info: React.ErrorInfo) => {
        dropResultQuery();
        // The terminal says what happened, an error would also raise a toast
        logger.warn('Failed to show a query result', { error: stringifyError(error), stack: info.componentStack ?? '' }, LOG_CTX);
        controllerRef.current?.writeStatus(`Failed to show the result: ${stringifyError(error)}`);
    };

    React.useEffect(() => {
        if (hyperDBSupportError != null) return;

        let cancelled = false;
        // The logins of the shell are setups of the runtime by an id each
        let loginCount = 0;
        // The connection of the shell to the embedded Hyper, a connection of its runtime: the statements of the shell run
        // with the query executor of the runtime on it and its catalog follows them
        let session: EmbeddedSession | null = null;
        let shell: DashQLShell | null = null;
        let fileRegistry: ShellFileRegistry | null = null;

        const setup = async () => {
            setStatus('Instantiating hyperdb-wasm');
            if (setupEmbeddedDatabase == null) throw new Error('The shell has no embedded database');
            const database = await setupEmbeddedDatabase(LOG_CTX, progress => {
                if (!cancelled) {
                    setStatus(`Instantiating hyperdb-wasm: ${formatInstantiationProgress(progress.bytesLoaded, progress.bytesTotal)}`);
                }
            });
            void database.getVersion()
                .then(version => {
                    if (!cancelled) onEngineVersion(version);
                })
                .catch(error => {
                    logger.warn('Failed to load engine version', { error: stringifyError(error) }, LOG_CTX);
                });

            setStatus(INSTANTIATING_SHELL);
            const core = await setupCore(LOG_CTX);
            // A later setup of the page takes the connection
            if (cancelled) return;
            const nextSession = await connectEmbeddedSession(runtime, shellHistory.connectionId);
            if (cancelled) {
                nextSession.close();
                return;
            }
            session = nextSession;
            const loginCommand = createLoginCommand({
                requestForm: loginDialog.request,
                authenticate: async (form, signal, onProgress) => {
                    const oauthRedirect = appConfigRef.current?.connectors?.salesforce?.auth?.oauthRedirect;
                    if (!oauthRedirect) throw new Error('Salesforce OAuth redirect is not configured');
                    const params: connectionTypes.SalesforceConnectionParams = {
                        instanceUrl: form.instanceUrl,
                        appConsumerKey: form.appConsumerKey,
                        appConsumerSecret: '',
                        login: form.loginHint,
                    };
                    // The runtime logs in with the flow of this login, the window of the click of the user
                    const loginId = `shell-login-${++loginCount}`;
                    const cancel = () => runtime.cancelSetup(loginId);
                    signal?.addEventListener('abort', cancel, { once: true });
                    const messages: Partial<Record<ConnectionStatus, string>> = {
                        [ConnectionStatus.PKCE_GENERATION_STARTED]: 'Preparing secure Salesforce login',
                        [ConnectionStatus.WAITING_FOR_OAUTH_CODE_VIA_LINK]: 'Waiting for Salesforce authorization in your browser',
                        [ConnectionStatus.WAITING_FOR_OAUTH_CODE_VIA_WINDOW]: 'Waiting for Salesforce authorization',
                        [ConnectionStatus.ACCESS_TOKEN_REQUESTED]: 'Exchanging Salesforce authorization code',
                        [ConnectionStatus.DATA_CLOUD_TOKEN_REQUESTED]: 'Requesting Data Cloud credentials',
                    };
                    try {
                        const outcome = await runtime.authenticateSalesforce(loginId, params, {
                            oauthRedirect,
                            forceRelogin: appConfigRef.current?.settings?.forceReLogin ?? false,
                        }, {
                            oauthFlow: new AppOAuthFlow(appEvents, desktop, form.oauthPopup ?? null),
                            // The tokens come with the outcome
                            onStep: step => {
                                const message = messages[step];
                                if (message) {
                                    onProgress?.(message);
                                    loginDialog.update({ status: message });
                                }
                            },
                        });
                        if (outcome.status === 'cancelled') throw signal?.reason ?? new DOMException(outcome.message ?? 'The login was cancelled', 'AbortError');
                        if (outcome.authentication == null) throw new LoggableException(outcome.message ?? 'The login failed', outcome.data, LOG_CTX);
                        const { tokens, userInfo } = outcome.authentication;
                        const coreUserInfo = (userInfo ?? undefined) as connectionTypes.SalesforceCoreUserInfo | undefined;
                        loginDialog.update({
                            status: 'Received Data Cloud access token',
                            coreAccessToken: tokens.core,
                            dataCloudAccessToken: tokens.dataCloud,
                            login: coreUserInfo?.preferredUsername ?? coreUserInfo?.email ?? '',
                        });
                        return { coreAccessToken: tokens.core, dataCloudAccessToken: tokens.dataCloud, coreUserInfo };
                    } finally {
                        signal?.removeEventListener('abort', cancel);
                    }
                },
                onSuccess: async (form, authentication) => {
                    const organizationId = authentication.coreUserInfo?.organizationId
                        ?? authentication.dataCloudAccessToken.jwt.payload.orgId;
                    if (organizationId) {
                        try {
                            await loginHistory.record({
                                organizationId,
                                name: form.alias,
                                instanceUrl: authentication.coreAccessToken.instanceUrl ?? form.instanceUrl,
                                appConsumerKey: form.appConsumerKey,
                                loginHint: authentication.coreUserInfo?.preferredUsername
                                    ?? authentication.coreUserInfo?.email,
                            });
                        } catch (error) {
                            logger.warn('Failed to persist Salesforce login history', {
                                error: stringifyError(error),
                            }, LOG_CTX);
                        }
                    } else {
                        logger.warn('Salesforce login did not return an organization ID; history was not updated', {}, LOG_CTX);
                    }
                    loginDialog.succeed(`Authenticated with Salesforce as ${form.alias}`);
                },
                onError: error => {
                    loginDialog.fail(stringifyError(error));
                    return 'retry';
                },
            });
            const files = new ShellFileRegistry(logger, database);
            fileRegistry = files;
            // Change the functions of the session, then let the catalog loader read them, also after a failure that
            // changed some
            const refreshingFunctions = async <T,>(change: () => Promise<T>): Promise<T> => {
                try {
                    return await change();
                } finally {
                    // pg_proc has only the names of the functions, their manifests describe them
                    const channel = runtime.channel<EmbeddedDatabaseChannel>(runtime.store.get('connection', nextSession.connectionId));
                    const functions = channel?.extensions().flatMap(extension => extension.declarations) ?? [];
                    runtime.dispatch({ connection: nextSession.connectionId }, { kind: 'functionsTouched', value: { functions } });
                    await runtime.waitForCatalog(nextSession.connectionId);
                }
            };
            const shellChannel = () => {
                const channel = runtime.channel<EmbeddedDatabaseChannel>(runtime.store.get('connection', nextSession.connectionId));
                if (channel == null) throw new Error('The shell is not connected to the embedded Hyper');
                return channel;
            };
            fileRegistryRef.current = files;
            const commands: DashQLShellCommand[] = [
                createExamplesCommand({
                    requestSnippet: snippetsDialog.request,
                    splitPrompts: text => {
                        if (shell == null) throw new Error('Shell is not ready');
                        return splitShellScript(shell.core, shell.catalog, text);
                    },
                    // The prompts are filled in once the command finished
                    queuePrompts: prompts => controllerRef.current?.queuePrompts(prompts),
                }),
                createDialogCommand('format', 'Open the SQL formatter', signal => {
                    if (shell == null) throw new Error('Shell is not ready');
                    return formatDialog.request(shell.core, shell.catalog, signal);
                }),
                createDialogCommand('plan', 'Open the query plan viewer', signal => {
                    if (shell == null) throw new Error('Shell is not ready');
                    return planDialog.request(shell.core, signal);
                }),
                createDialogCommand('share', 'Share a SQL script as a URL', signal => {
                    if (shell == null) throw new Error('Shell is not ready');
                    return shareDialog.request(shell.core, shell.catalog, signal);
                }),
                loginCommand,
                createShellLastCommand(reopenResultQuery),
                filesCommand,
                // The functions of an extension are temporary functions of the session of the statements of the shell,
                // the channel of its connection installs them there. An update of the catalog reads them from pg_proc,
                // completion offers them once it settled.
                createExtensionCommand({
                    core,
                    installed: () => shellChannel().extensions(),
                    resolve: (source, signal) => resolveExtension(source, { core, database, httpClient, readFile: path => files.readFile(path) }, signal),
                    install: (artifact, allowedOrigins, signal) =>
                        refreshingFunctions(() => shellChannel().installExtension(artifact, allowedOrigins, signal)),
                    drop: (name, signal) => refreshingFunctions(() => shellChannel().dropExtension(name, signal)),
                }),
            ];
            const nextShell = await DashQLShell.create({
                core,
                catalog: nextSession.catalog,
                // The executor analyzes the results as computations on the database of the shell, the connection lists
                // their queries
                environment: createShellEnvironment((connectionId, args) => runtime.execute(connectionId, args), nextSession.connectionId, {
                    // The prompt returns once the catalog followed the statement, waiting must not fail it
                    afterStatement: async () => {
                        try {
                            await runtime.waitForCatalog(nextSession.connectionId);
                        } catch (error) {
                            logger.warn('Failed to update the catalog of the shell', { error: stringifyError(error) }, LOG_CTX);
                        }
                    },
                    previewResult: (queryId, limit) => runtime.previewResult(queryId, 0, limit, false),
                    releaseResult,
                }),
                commands,
            });
            if (cancelled) {
                nextShell.destroy();
                return;
            }
            shell = nextShell;
            setShell(nextShell);
            setStatus('');

            // Offer the statements of a shared script one after another
            const sharedScript = readShareScriptFromLocation();
            if (sharedScript == null) return;
            try {
                const text = await decodeShareScript(sharedScript);
                if (cancelled) return;
                const prompts = splitShellScript(nextShell.core, nextShell.catalog, text);
                if (prompts.length === 0) return;
                controllerRef.current?.writeStatus(`Shared script with ${prompts.length} ${prompts.length === 1 ? 'statement' : 'statements'}. Press Enter to run each, Ctrl+C to skip the rest.`);
                controllerRef.current?.queuePrompts(prompts);
            } catch (error) {
                if (cancelled) return;
                logger.warn('Failed to load shared script', { error: stringifyError(error) }, LOG_CTX);
                controllerRef.current?.writeStatus(`Failed to load shared script: ${stringifyError(error)}`);
            }
        };

        void setup().catch(error => {
            if (cancelled) return;
            const message = `Failed to load shell: ${stringifyError(error)}`;
            logger.warn(message, {}, LOG_CTX);
            setStatus(message);
        });

        return () => {
            cancelled = true;
            // The shell goes once the view let go of it
            setShell(null);
            fileRegistryRef.current = null;
            // The connection stops after the shell, its channel closes the session
            void (fileRegistry?.dispose() ?? Promise.resolve()).finally(() => session?.close());
        };
    }, [appEvents, runtime, filesCommand, setupCore, formatDialog, httpClient, hyperDBSupportError, logger, loginDialog, loginHistory, planDialog, desktop, onEngineVersion, shellHistory, releaseResult, reopenResultQuery, setupEmbeddedDatabase, shareDialog, snippetsDialog]);

    if (hyperDBSupportError != null) {
        return (
            <main className={styles.page} aria-label="HyperDB Shell">
                <section className={styles.unsupported} role="alert">
                    <h1>Unsupported platform</h1>
                    <p>{hyperDBSupportError}</p>
                </section>
            </main>
        );
    }

    return (
        <main className={styles.page} aria-label="HyperDB Shell">
            <div className={styles.terminal}>
                <ShellView
                    shell={shell}
                    greeter={SHELL_GREETER}
                    status={status === INSTANTIATING_SHELL && coreProgress != null
                        ? `${status}: ${formatInstantiationProgress(Number(coreProgress.bytesLoaded), Number(coreProgress.bytesTotal))}`
                        : status}
                    prompt="hyperdb> "
                    inputAriaLabel="HyperDB shell input"
                    keywordCase={keywordCase}
                    onQueryResult={showResultQuery}
                    controller={controllerRef}
                />
            </div>
            {resultQuery != null && (
                <ShellQueryResultOverlay
                    query={resultQuery}
                    onClose={closeResultQuery}
                    onError={showResultError}
                    dismissOnClickOutside={false}
                />
            )}
            {dialog}
            {formatterDialog}
            {queryPlanDialog}
            {shareScriptDialog}
            {snippetsBrowserDialog}
            {fileDialogs}
        </main>
    );
};
