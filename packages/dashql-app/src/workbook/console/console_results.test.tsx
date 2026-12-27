import { act } from '@akohn/dashql-react/testing/react_act';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { fakeScriptModel } from '@akohn/dashql-react/testing/fake_models';
import { expect, it, vi } from 'vitest';

import { ConsoleResults } from './console_results.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

it('offers to run an outdated result', () => {
    const model = fakeScriptModel({ outdated: { connectionName: 'Hyper', offline: false, upstream: null, inputs: [] } });
    const root = createTestRoot();
    const strip = () => root.container.querySelector('[data-testid="outdated-result-strip"]')!;
    act(() => root.render(<ConsoleResults model={model} />));
    act(() => strip().querySelector('button')!.click());
    expect(model.run).toHaveBeenCalledOnce();
    root.unmount();
});
