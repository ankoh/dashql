import { CHART_FORMAT_FUNCTIONS } from '@akohn/dashql/platform/workbook/chart_config';

/// The modules that render Vega-Lite charts, loaded on first use to keep them out of the startup bundle.
export interface VegaModules {
    /// Embed a Vega-Lite spec into an element
    embed: typeof import('vega-embed').default;
    /// The Vega runtime, e.g. to build changesets
    vega: typeof import('vega-embed').vega;
    /// The Vega-Lite compiler, e.g. to check specs
    vegaLite: typeof import('vega-embed').vegaLite;
    /// The expression interpreter, it avoids the `Function()` eval of Vega that CSP forbids
    expressionInterpreter: typeof import('vega-interpreter').expressionInterpreter;
}

let loading: Promise<VegaModules> | null = null;

/// Load the Vega modules once
export function loadVega(): Promise<VegaModules> {
    loading ??= Promise.all([import('vega-embed'), import('vega-interpreter')])
        .then(([embed, interpreter]) => {
            // The format types of the numbers of the chart config, functions of the expressions of every view
            for (const [name, format] of Object.entries(CHART_FORMAT_FUNCTIONS)) embed.vega.expressionFunction(name, format);
            return {
                embed: embed.default,
                vega: embed.vega,
                vegaLite: embed.vegaLite,
                expressionInterpreter: interpreter.expressionInterpreter,
            };
        })
        .catch(error => {
            loading = null;
            throw error;
        });
    return loading;
}
