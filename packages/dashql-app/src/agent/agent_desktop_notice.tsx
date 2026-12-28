import * as React from 'react';
import * as styles from '../workbook/feed/workbook_composer.module.css';

import { useVersionCheck } from '../host/version/version_check.js';
import { RESULT_OK } from '../utils/result.js';

/// The disk image of the desktop app: the stable release before the latest, DashQL Dev on the channel dev. Null until
/// the manifest is there
function useDesktopDownload(): URL | null {
    const { stable, latest, dev } = useVersionCheck();
    for (const release of [stable.release, latest.release, dev.release]) {
        if (release?.type !== RESULT_OK) continue;
        const dmg = release.value.bundles.find(bundle => bundle.bundle_type === 'Dmg');
        if (dmg != null) return dmg.url;
    }
    return null;
}

/// The AI of the prompt without the agents of a host, on the web and in the iOS app: agents run only in the desktop app
/// for macOS, which runs a harness of the Mac for a question (docs/design/agent_integration.md)
export const AgentDesktopNotice: React.FC = () => {
    const download = useDesktopDownload();
    return (
        <div className={styles.composer_notice} role="note" data-testid="composer-agent-desktop">
            Agents run in the DashQL desktop app for macOS: it runs Claude Code, Codex or opencode of your Mac on this
            workbook.{' '}
            {download != null
                ? <a href={download.toString()} target="_blank" rel="noreferrer" data-testid="composer-agent-download">Download it</a>
                : 'The version menu lists the downloads.'}
        </div>
    );
};
