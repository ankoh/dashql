import * as React from 'react';
import * as styles from './console_results.module.css';

import type { ScriptModel } from '@akohn/dashql-react/models/script_model';
import { IndicatorStatus } from '@akohn/dashql-react/components/status_indicator';
import { useObservedSize } from '@akohn/dashql-react/components/size_observer';
import { EntryStatusBar } from '../entry_status_bar.js';
import { deriveEntryStatus } from '../entry_status_model.js';
import { FeedEntryFooter, FeedEntryTabStrip, useFeedEntryTabs } from '../feed/feed_entry_footer.js';
import { useOnceEdited } from '../editor/editor_focus.js';
import { OutdatedResultFrame } from '../persistence/outdated_result.js';
import { useWorkbookReadOnly } from '../workbook_read_only.js';

interface Props {
    model: ScriptModel;
}

/// The results of the latest query of the script of the console: the status bar with the result tabs and Cancel, the
/// panel of the selected tab fills the space below it. The script runs from the bar of the workbook.
export function ConsoleResults(props: Props): React.ReactElement {
    const { model } = props;
    const query = model.query;
    const state = query?.query ?? null;
    const status = deriveEntryStatus(state);
    const visualizeQuery = model.script.annotations.visualizeQuery ?? null;
    const caption = model.script.annotations.caption ?? null;
    const tabs = useFeedEntryTabs(query, visualizeQuery);
    const panelRef = React.useRef<HTMLDivElement>(null);
    const panelHeight = Math.floor(useObservedSize(panelRef)?.height ?? 0);
    const running = status.indicator === IndicatorStatus.Running;
    const { cancel } = model;
    const runnable = !useWorkbookReadOnly() && !model.runActive;
    const outdated = useOnceEdited(model.outdated != null) ? model.outdated : null;
    return (
        <div className={styles.results} data-outdated={outdated != null || undefined}>
            <EntryStatusBar
                status={status}
                expanded={state != null}
                onCancel={running ? () => void cancel() : undefined}
                tabs={<FeedEntryTabStrip tabs={tabs} />}
            />
            {/* A result that no longer fits the script fades, the strip below tells why and what it doesn't show */}
            <OutdatedResultFrame ref={panelRef} className={styles.panel} outdated={outdated} onRun={runnable ? () => void model.run() : undefined}>
                {query != null && panelHeight > 0 && (
                    <FeedEntryFooter
                        model={query}
                        visualizeQuery={visualizeQuery}
                        caption={caption}
                        selectedTab={tabs.selectedTab}
                        panelHeight={panelHeight}
                    />
                )}
            </OutdatedResultFrame>
        </div>
    );
}
