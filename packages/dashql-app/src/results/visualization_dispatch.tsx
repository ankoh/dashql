import * as React from 'react';

import {
    VisualizationDispatch as VisualizationDispatchView,
    type VisualizationDispatchProps,
} from '@akohn/dashql-react/components/visualization/visualization_dispatch';
import { TableColumnHeader } from '@akohn/dashql-react/components/data_table/data_table';
import { QueryResultView } from './query_result_view.js';

// The visualization of a query in the app (VisualizationDispatch of @akohn/dashql-react): the result table of the app
// for the table renderer

type Props = Omit<VisualizationDispatchProps, 'table'>;

/// Renders the visualization of a query with `@vis` tags, dispatching on the renderer named by the tag
export function VisualizationDispatch(props: Props): React.ReactElement {
    return (
        <VisualizationDispatchView
            {...props}
            table={() => (
                <QueryResultView
                    model={props.model}
                    columnHeader={TableColumnHeader.OnlyColumnName}
                    fitHeight={false}
                    compact
                />
            )}
        />
    );
}
