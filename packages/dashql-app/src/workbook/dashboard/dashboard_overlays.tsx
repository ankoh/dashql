import * as React from 'react';

import type { ScriptModel } from '@akohn/dashql-react/models/script_model';
import { ChartBuilderOverlay } from '../chart_builder/chart_builder_overlay.js';
import { ResultTableOverlay } from '../../results/result_table_overlay.js';
import { scriptDisplayName } from '@akohn/dashql/platform/workbook/script_types';

/// The overlay that the board shows over its cards. The board owns it, a card that gets a renderer is rendered anew
/// as a visualized card and would close an overlay of its own.
export type DashboardOverlayState = { scriptKey: number; kind: 'chart' | 'editor' | 'table' } | null;

interface ChartProps {
    /// The script, every edit of the spec is staged as a diff of it, like in the feed
    model: ScriptModel;
    onClose: () => void;
}

/// The chart builder of a script, the preview shows its latest result
export function DashboardChartOverlay(props: ChartProps): React.ReactElement {
    const { model } = props;
    return (
        <ChartBuilderOverlay
            scriptName={scriptDisplayName(model.script.fileName)}
            visualizeQuery={model.script.annotations.visualizeQuery}
            model={model.query}
            onChange={spec => void model.setVisSpec(spec)}
            onClose={props.onClose}
        />
    );
}

interface TableProps {
    model: ScriptModel;
    onClose: () => void;
}

/// The full result table of a script, the card shows the rows that fit into it
export function DashboardTableOverlay(props: TableProps): React.ReactElement | null {
    if (props.model.query == null) return null;
    return <ResultTableOverlay scriptName={scriptDisplayName(props.model.script.fileName)} model={props.model.query} onClose={props.onClose} />;
}
