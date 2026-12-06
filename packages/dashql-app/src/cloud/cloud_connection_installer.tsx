import * as React from 'react';
import * as styles from './cloud_installer.module.css';

import { ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { TrashIcon } from '@akohn/dashql-react/components/symbol_icon';
import type { ConnectionState } from '@akohn/dashql/platform/connections/connection_state';
import { CloudInstaller } from './cloud_installer.js';
import { cloudDatabaseOf, useCloudQuery } from './cloud_query.js';
import { useCloudState } from './cloud_state.js';
import { useRuntime } from '@akohn/dashql-react/hooks';
import { dropCloudStore } from './cloud_store_schema.js';

// The installer of DashQL in a cloud. The local cloud also drops its tables to try the installer again.

export interface CloudConnectionInstallerProps {
    /// The cloud connection, online
    cloud: ConnectionState;
}

export function CloudConnectionInstaller(props: CloudConnectionInstallerProps): React.ReactElement {
    const { cloud } = props;
    const cloudState = useCloudState(cloud.connectionId);
    const query = useCloudQuery(cloud.connectionId)!;
    const runtime = useRuntime();
    const database = cloudDatabaseOf(cloud);
    const local = cloud.localCloud;
    const installation = cloudState?.installation ?? null;
    // A reset of the local cloud shows a new installer
    const [resets, setResets] = React.useState(0);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    const refresh = async () => await cloudState?.refresh();

    const run = async (action: () => Promise<void>) => {
        setBusy(true);
        setError(null);
        try {
            await action();
        } catch (error) {
            setError(error instanceof Error ? error.message : String(error));
        } finally {
            setBusy(false);
        }
    };
    const resetLocalCloud = () => run(async () => {
        if (!window.confirm('Reset the local cloud? It drops the tables of DashQL in this browser with the published workbooks.')) return;
        try {
            await dropCloudStore(runtime.core, query, { database });
        } finally {
            setResets(count => count + 1);
            await refresh();
        }
    });

    const resetAction = local && installation != null && installation.state !== 'unreachable' && installation.state !== 'missing'
        ? (
            <IconButton variant={ButtonVariant.Invisible} size={ButtonSize.Small} aria-label="Reset local cloud" disabled={busy}
                onClick={() => void resetLocalCloud()} data-testid="cloud-reset-local">
                <TrashIcon size={16} />
            </IconButton>
        )
        : null;
    return (
        <>
            <CloudInstaller
                key={`${cloud.connectionId} ${resets}`}
                query={query}
                options={{ database }}
                installation={installation}
                loading={cloudState?.loading ?? true}
                lookError={cloudState?.error ?? null}
                refresh={refresh}
                actions={resetAction}
            />
            {error && <p className={styles.error} role="alert">{error}</p>}
        </>
    );
}
