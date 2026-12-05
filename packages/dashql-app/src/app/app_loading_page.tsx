import * as React from 'react';
import type * as core from '@akohn/dashql';

import * as baseStyles from '@akohn/dashql-react/components/banner_page.module.css';

import { Button, ButtonVariant } from '@akohn/dashql-react/components/button';
import { getStatusFromProgressCounter, IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';
import { useDashQLCoreSetup } from '../host/core_provider.js';
import { useStorageMigrationStatus } from '../storage/storage_provider.js';
import { AppSetupPage } from './app_setup_page.js';
import { noteAppSetupStatus } from '../telemetry/app_telemetry.js';

interface Props {
    pauseAfterSetup: boolean;
    /// The progress of the restore, null until it started
    progress: core.RestoreProgress | null;
    embeddedDatabaseStatus: IndicatorStatus;
    /// Why the setup failed, null while it did not fail
    error?: string | null;
    /// Confirm the finished setup, absent while the setup did not finish. The page asks for it when it pauses after
    /// the setup.
    onContinue?: () => void;
}

export const AppLoadingPage: React.FC<Props> = (props: Props) => {
    const coreSetup = useDashQLCoreSetup();
    const migrationStatus = useStorageMigrationStatus();

    // Subscribe core setup.
    // Core setup does not have to run to completion, we're skipping past the loader before the wasm setup is done.
    const [coreStatus, setCoreStatus] = React.useState<IndicatorStatus>(IndicatorStatus.None);
    React.useEffect(() => {
        const abort = new AbortController();
        const run = async () => {
            try {
                setCoreStatus(IndicatorStatus.Running);
                await coreSetup("app_loader");
                if (!abort.signal.aborted) {
                    setCoreStatus(IndicatorStatus.Succeeded);
                }
            } catch {
                setCoreStatus(IndicatorStatus.Failed);
            }
        };
        run();
        return () => abort.abort();
    }, [coreSetup]);

    const status = {
        applyMigrations: migrationStatus,
        initializeCore: coreStatus,
        initializeHyperDB: props.embeddedDatabaseStatus,
        discoverWorkbooks: getStatusFromProgressCounter(props.progress?.restoreConnections),
        loadWorkbookScripts: getStatusFromProgressCounter(props.progress?.restoreWorkbookScripts),
    };
    // The telemetry events of the setup take the times the steps start and end, a render that changes nothing notes nothing
    React.useEffect(() => noteAppSetupStatus(status));

    return (
        <AppSetupPage
            status={status}
            error={props.error}
            actions={props.pauseAfterSetup && (
                <div className={baseStyles.card_actions}>
                    <div className={baseStyles.card_actions_right}>
                        <Button
                            variant={ButtonVariant.Primary}
                            disabled={props.onContinue == null}
                            onClick={props.onContinue}
                        >
                            Continue
                        </Button>
                    </div>
                </div>
            )}
        />
    );
};
