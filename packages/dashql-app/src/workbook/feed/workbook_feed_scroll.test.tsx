import * as React from 'react';
import { List, type RowComponentProps } from 'react-window';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { act, waitForRender } from '@akohn/dashql-react/testing/react_act';
import { createTestRoot } from '@akohn/dashql-react/testing/react_root';
import { useWorkbookFeedLayout } from './workbook_feed_layout.js';

/// The cards are lower while the feed is hidden, like the card of a script without its editor
function Row(props: RowComponentProps<{ active: boolean }>) {
    return <div style={props.style}><div style={{ height: props.active ? 400 : 100 }} /></div>;
}

const ENTRIES = [1, 2, 3].map(scriptId => ({ scriptId, estimatedHeight: 200 }));

/// A list with the layout of the feed. The page is higher while it hides the feed, like one without the tab bar.
function Feed(props: { active: boolean }) {
    const layout = useWorkbookFeedLayout(ENTRIES, 0, 0, props.active);
    return (
        <div ref={layout.listContainerRef} style={{ height: props.active ? 500 : 700, width: 300, visibility: props.active ? undefined : 'hidden' }}>
            <List
                listRef={layout.listRef}
                style={{ width: layout.listWidth, height: layout.listHeight }}
                rowCount={ENTRIES.length}
                rowHeight={layout.rowHeights}
                rowComponent={Row}
                rowProps={{ active: props.active }}
            />
        </div>
    );
}

describe('the scroll position of the feed', () => {
    let root: ReturnType<typeof createTestRoot>;
    beforeEach(() => { root = createTestRoot(); });
    afterEach(() => root.unmount());

    const frames = async () => {
        for (let i = 0; i < 4; ++i) await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
    };

    it('comes back after the feed was hidden', async () => {
        root.render(<Feed active={true} />);
        const list = () => root.container.querySelector<HTMLElement>('[role="list"]')!;
        // The cards are measured
        await waitForRender(() => expect(list().scrollHeight).toBeGreaterThan(1200));
        await act(async () => { list().scrollTop = list().scrollHeight; });
        await frames();
        const [end, height] = [list().scrollTop, list().scrollHeight];
        expect(end).toBeGreaterThan(600);

        root.render(<Feed active={false} />);
        await frames();
        expect(list().scrollHeight).toBe(height);
        root.render(<Feed active={true} />);
        await frames();
        expect(list().scrollTop).toBe(end);
    });
});
