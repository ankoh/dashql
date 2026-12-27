import * as React from 'react';

import type { Runtime } from '@akohn/dashql/runtime';

import { RuntimeContextProvider } from '../use_view.js';

/// The views of a store that a test hands to a fake runtime, by kind and id
export type FakeViews = (kind: string, id: unknown) => unknown;

/// A runtime without connections, workbooks and queries, for tests that render a component next to the runtime: its
/// views are null, nothing changes and no handle has a table. Everything else, e.g. a command, throws unless the test
/// passes it. A test of what a component does with the runtime uses a runtime (`createTestRuntime`, `TestRuntime`).
export function fakeRuntime(members: Partial<Runtime> = {}, views: FakeViews = () => null): Runtime {
    const unsubscribe = () => { };
    const all = new Map<never, never>();
    const fake = {
        store: { get: views, all: () => all, subscribe: () => unsubscribe, subscribeKind: () => unsubscribe },
        computeDatabase: { ready: false, subscribe: () => unsubscribe },
        connection: () => null,
        table: () => undefined,
        ...members,
    };
    return new Proxy(fake, {
        get(target, key) {
            if (typeof key === 'string' && !(key in target)) throw new Error(`the fake runtime has no '${key}', the test passes what it needs`);
            return Reflect.get(target, key) as unknown;
        },
    }) as unknown as Runtime;
}

/// Provide a fake runtime to the components below, one without anything by default
export function FakeRuntime(props: { runtime?: Runtime; children?: React.ReactNode }): React.ReactElement {
    const [empty] = React.useState(() => fakeRuntime());
    return React.createElement(RuntimeContextProvider, { value: props.runtime ?? empty }, props.children);
}
