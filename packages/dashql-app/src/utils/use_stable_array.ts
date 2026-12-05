import * as React from 'react';

/// The array of the last render while its elements are identical, so that the effects and memos that depend on it
/// don't run again for an equal array
export function useStableArray<T>(values: T[]): T[] {
    const ref = React.useRef(values);
    if (ref.current.length !== values.length || ref.current.some((value, i) => value !== values[i])) {
        ref.current = values;
    }
    return ref.current;
}
