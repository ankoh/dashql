import { act } from '@akohn/dashql-react/testing/react_act';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { fakeScriptModel } from '@akohn/dashql-react/testing/fake_models';
import { expect, it, vi } from 'vitest';

import { WorkbookReadOnlyContext } from '../workbook_read_only.js';
import { ConsoleResults } from './console_results.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

it('offers to run an outdated result, not in a read-only workbook', () => {
    const model = fakeScriptModel({ outdated: { connectionName: 'Hyper', offline: false, upstream: null, inputs: [] } });
    const root = createTestRoot();
    const render = (readOnly: boolean) => act(() => root.render(
        <WorkbookReadOnlyContext.Provider value={readOnly}><ConsoleResults model={model} /></WorkbookReadOnlyContext.Provider>,
    ));
    const strip = () => root.container.querySelector('[data-testid="outdated-result-strip"]')!;
    render(false);
    act(() => strip().querySelector('button')!.click());
    expect(model.run).toHaveBeenCalledOnce();

    render(true);
    expect(strip().querySelector('button')).toBeNull();
    root.unmount();
});
