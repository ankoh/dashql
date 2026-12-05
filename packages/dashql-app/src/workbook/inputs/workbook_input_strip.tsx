import * as React from 'react';

import type { ModifyWorkbookScripts } from '@akohn/dashql/platform/workbook/workbook_scripts';
import { ConnectionHealth } from '@akohn/dashql/platform/connections/connection_state';
import { useConnectionList, useConnections, useOutdatedScripts, useWorkbookInputs } from '@akohn/dashql-react/hooks';
import { OutdatedInputsNote, type OutdatedResultsSummary } from '../persistence/outdated_result.js';
import { StageSection } from '../stage_section.js';
import { WorkbookInputFilter } from './workbook_input_filter.js';
import { filterRowOrder } from './workbook_input_presets.js';
import { useApplyWorkbookInput } from './use_apply_workbook_input.js';
import type { WorkbookInput } from '@akohn/dashql/platform/workbook/workbook_inputs';

import * as styles from './workbook_inputs.module.css';

interface Props {
    workbookId: string;
    modifyWorkbookScripts: ModifyWorkbookScripts;
    className?: string;
}

const NO_INPUTS: WorkbookInput[] = [];

/// The scripts that show outdated results because they or scripts upstream read inputs, and the offline connections
/// that are why, null without such scripts
function useOutdatedInputs(workbookId: string, inputs: WorkbookInput[]): OutdatedResultsSummary | null {
    const outdated = useOutdatedScripts(workbookId);
    const connections = useConnections();
    const list = useConnectionList();
    return React.useMemo(() => {
        const readers = new Set(inputs.flatMap(input => input.consumers.map(consumer => consumer.scriptKey)));
        const scripts = outdated.filter(script => script.causes.some(cause => readers.has(cause)));
        if (scripts.length === 0) return null;
        const offline = new Set<string>();
        for (const { connectionId } of scripts) {
            const connection = connections.get(connectionId);
            if (connection?.connectionHealth === ConnectionHealth.ONLINE) continue;
            // The name with the ordinal of the list, like the headers of the scripts name the connection
            const listed = list?.connections.find(entry => entry.connectionId === connectionId)?.label.name;
            offline.add(listed ?? connection?.label.name ?? 'A connection');
        }
        return { count: scripts.length, offlineConnections: [...offline] };
    }, [inputs, outdated, connections, list]);
}

/// The inputs of a workbook as one filter row in the section "Parameters" at the top of a view, the time inputs first.
/// Renders nothing without inputs.
export function WorkbookInputStrip(props: Props): React.ReactElement | null {
    const inputs = useWorkbookInputs(props.workbookId) ?? NO_INPUTS;
    const row = React.useMemo(() => filterRowOrder(inputs), [inputs]);
    const { apply, literalOf, busyInputs } = useApplyWorkbookInput(props.workbookId, props.modifyWorkbookScripts);
    const outdated = useOutdatedInputs(props.workbookId, inputs);
    if (inputs.length === 0) return null;
    return (
        <StageSection label="Parameters" className={props.className} testId="workbook-input-strip">
            <div className={styles.row} role="group" aria-label="Inputs of the workbook">
                {row.map(input => (
                    <WorkbookInputFilter
                        key={input.name}
                        input={input}
                        busy={busyInputs.has(input.name)}
                        literalOf={literalOf}
                        onCommit={apply}
                    />
                ))}
                {/* The results that don't show the values of the inputs, e.g. of an offline connection */}
                {outdated != null && <OutdatedInputsNote summary={outdated} />}
            </div>
        </StageSection>
    );
}
