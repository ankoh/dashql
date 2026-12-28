import { describe, expect, it, vi } from 'vitest';

import type * as core from '../../core/index.js';
import { HandleTable } from './handles.js';
import { RuntimeStore, type RuntimeViewSource, type ViewProjection } from './runtime_store.js';
import type { UpdateScheduler } from './update_scheduler.js';

/// A scheduler that flushes only when the test says so
const MANUAL: UpdateScheduler = { afterTask: () => { }, beforeFrame: () => 0, cancelFrame: () => { } };

/// A runtime that hands out the changes and the views that the test sets
class FakeSource implements RuntimeViewSource {
    changes: core.SliceChange[] = [];
    effects: core.HandleEffect[] = [];
    readonly views_ = new Map<string, unknown>();
    readonly reads: string[] = [];

    takeChanges(): core.ChangeSet {
        const changes = this.changes;
        const effects = this.effects;
        this.changes = [];
        this.effects = [];
        return { changes, effects };
    }

    views<K extends core.ViewKind>(kind: K, ids: core.ViewId<K>[]): (core.ViewOf<K> | null)[] {
        this.reads.push(kind);
        return ids.map(id => (this.views_.get(`${kind}:${String(id)}`) ?? null) as core.ViewOf<K> | null);
    }

    /// A slice moves to a view
    set(kind: core.ViewKind, id: string | number, revision: number, view: unknown): void {
        this.views_.set(`${kind}:${String(id)}`, view);
        this.changes.push({ kind, id, revision });
    }
}

describe('RuntimeStore', () => {
    it('reads the views of a kind once per flush, in the order of the changes', () => {
        const source = new FakeSource();
        const store = new RuntimeStore(new HandleTable(), MANUAL);
        store.attach(source);
        source.set('workbookDerived', 'w1', 2, { scriptKeys: [] });
        source.set('workbook', 'w1', 3, { name: 'second' });
        source.set('workbookDerived', 'w2', 4, { scriptKeys: [] });
        store.flush();
        expect(source.reads).toEqual(['workbookDerived', 'workbook']);
        expect(store.ids('workbookDerived')).toEqual(['w1', 'w2']);
    });

    it('skips a scheduled flush that another one overtook', () => {
        const source = new FakeSource();
        const scheduled: (() => void)[] = [];
        const scheduler: UpdateScheduler = { afterTask: flush => { scheduled.push(flush); }, beforeFrame: () => 0, cancelFrame: () => { } };
        const store = new RuntimeStore(new HandleTable(), scheduler);
        store.attach(source);
        const take = vi.spyOn(source, 'takeChanges');
        store.changed(true);
        store.flush();
        scheduled[0]();
        expect(take).toHaveBeenCalledTimes(1);
    });

    it('leaves the changes of a subscriber to the flush that they schedule', () => {
        const source = new FakeSource();
        const scheduled: (() => void)[] = [];
        const scheduler: UpdateScheduler = { afterTask: flush => { scheduled.push(flush); }, beforeFrame: () => 0, cancelFrame: () => { } };
        const store = new RuntimeStore(new HandleTable(), scheduler);
        store.attach(source);
        // The subscriber changes the workbook again and flushes, as a dispatch does
        const heard: unknown[] = [];
        store.subscribe('workbook', 'w', () => {
            heard.push(store.get('workbook', 'w'));
            if (heard.length > 1) return;
            source.set('workbook', 'w', 2, { name: 'second' });
            store.changed(true);
            store.flush();
            expect(store.get('workbook', 'w')).toEqual({ name: 'first' });
        });
        source.set('workbook', 'w', 1, { name: 'first' });
        store.flush();
        expect(heard).toEqual([{ name: 'first' }]);
        scheduled[0]();
        expect(heard).toEqual([{ name: 'first' }, { name: 'second' }]);
    });

    it('keeps the view of a slice whose projection throws until the slice changes again', () => {
        const source = new FakeSource();
        const errors: string[] = [];
        const store = new RuntimeStore(new HandleTable(), MANUAL, message => errors.push(message));
        let fail = false;
        const projection: ViewProjection<'connection', unknown> = {
            project: (_id, _prev, view) => {
                if (fail) throw new Error('the projection failed');
                return view;
            },
        };
        store.attach(source, { connection: projection } as never);
        source.set('connection', 'a', 1, { name: 'a1' });
        source.set('connection', 'b', 1, { name: 'b1' });
        store.flush();

        // The projection of one slice throws: it keeps its view, the other slices of the flush are projected
        fail = true;
        source.set('connection', 'a', 2, { name: 'a2' });
        source.set('workbook', 'w', 2, { name: 'w2' });
        store.flush();
        expect(store.get('connection', 'a')).toEqual({ name: 'a1' });
        expect(store.get('workbook', 'w')).toEqual({ name: 'w2' });
        expect(errors).toHaveLength(1);

        fail = false;
        source.set('connection', 'a', 3, { name: 'a3' });
        store.flush();
        expect(store.get('connection', 'a')).toEqual({ name: 'a3' });
    });

    it('keeps the views of a kind whose read throws', () => {
        const source = new FakeSource();
        const errors: string[] = [];
        const store = new RuntimeStore(new HandleTable(), MANUAL, message => errors.push(message));
        store.attach(source);
        source.set('workbook', 'w', 1, { name: 'w1' });
        store.flush();
        const views = source.views.bind(source);
        source.views = (() => { throw new Error('the views failed'); }) as typeof source.views;
        source.set('workbook', 'w', 2, { name: 'w2' });
        store.flush();
        expect(store.get('workbook', 'w')).toEqual({ name: 'w1' });
        expect(errors).toHaveLength(1);
        source.views = views;
        source.set('workbook', 'w', 3, { name: 'w2' });
        store.flush();
        expect(store.get('workbook', 'w')).toEqual({ name: 'w2' });
    });

    it('drops a slice that went or reads as null', () => {
        const source = new FakeSource();
        const store = new RuntimeStore(new HandleTable(), MANUAL);
        store.attach(source);
        source.set('workbook', 'w', 1, { name: 'w1' });
        source.set('workbook', 'v', 1, { name: 'v1' });
        store.flush();
        // Gone: the change says so, or the view is null
        source.changes.push({ kind: 'workbook', id: 'w', revision: null });
        source.views_.delete('workbook:v');
        source.changes.push({ kind: 'workbook', id: 'v', revision: 2 });
        store.flush();
        expect(store.get('workbook', 'w')).toBeNull();
        expect(store.get('workbook', 'v')).toBeNull();
        expect(store.ids('workbook')).toEqual([]);
    });

    it('closes at once and forgets a handle after the views of the flush, before the subscribers hear of them', () => {
        const source = new FakeSource();
        const handles = new HandleTable();
        const store = new RuntimeStore(handles, MANUAL);
        const channel = { close: vi.fn() };
        const handle = handles.register(channel);
        const table = handles.register('a table');
        const projected: unknown[] = [];
        const projection: ViewProjection<'connection', unknown> = {
            project: (_id, _prev, view) => {
                projected.push(handles.get(table));
                return view;
            },
        };
        store.attach(source, { connection: projection } as never);
        source.set('connection', 'c', 1, { channel: handle, table });
        store.flush();
        expect(handles.get(handle)).toBe(channel);

        const heard = vi.fn(() => expect(handles.size).toBe(0));
        store.subscribe('connection', 'c', heard);
        source.set('connection', 'c', 2, { channel: null, table: null });
        source.effects.push({ type: 'close', handle }, { type: 'release', handle: table });
        store.flush();
        expect(channel.close).toHaveBeenCalledTimes(1);
        expect(projected).toEqual(['a table', 'a table']);
        expect(heard).toHaveBeenCalledTimes(1);
        expect(handles.size).toBe(0);
    });
});
