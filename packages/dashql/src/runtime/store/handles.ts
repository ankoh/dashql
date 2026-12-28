/// The handles of the JavaScript objects that the Rust runtime names by a number (docs/design/dashql_runtime.md): the
/// channels of the connections, the Arrow tables of results and computations, the files of imports and exports. The
/// handle table is the one of the platform of the runtime (`Runtime.handles`).
///
/// The adapter registers an object and hands its handle over with the action that gives the object to a state. From
/// then on the runtime owns the handle, also when it refuses the action: the state keeps the handle where it keeps the
/// object and lets go of it with an effect, a refused action releases it. The adapter never releases a handle that it
/// handed over. The runtime closes an object at once through `close`, the object keeps its handle until the release.
/// Releases wait for the store, which runs the effects that are left with `apply` and forgets the handles once no view
/// of the store names them.
import type * as core from '../../core/index.js';

/// An object that a close reaches, e.g. a channel
export interface Closable {
    close?(): unknown;
}

/// The handle table of a runtime. A handle is never given out twice, releasing an unknown handle does nothing.
export class HandleTable {
    private nextHandle = 1;
    private readonly objects = new Map<number, unknown>();

    /// Keep an object under a new handle
    register(object: unknown): number {
        const handle = this.nextHandle++;
        this.objects.set(handle, object);
        return handle;
    }

    /// Keep the object of a handle under a new handle as well, e.g. a result table that a computation takes too
    duplicate(handle: number): number {
        if (!this.objects.has(handle)) throw new Error(`the handle ${handle} is unknown`);
        return this.register(this.objects.get(handle));
    }

    /// Replace the object of a handle, e.g. a table that was built under its handle
    set(handle: number, object: unknown): void {
        if (this.objects.has(handle)) this.objects.set(handle, object);
    }

    /// The object of a handle, undefined for none or one that was released
    get<T>(handle: number | null | undefined): T | undefined {
        return handle == null ? undefined : (this.objects.get(handle) as T | undefined);
    }

    /// Forget the object of a handle
    release(handle: number): void {
        this.objects.delete(handle);
    }

    /// Close the object of a handle, the handle stays until its release
    close(handle: number): void {
        const object = this.objects.get(handle) as Closable | null | undefined;
        object?.close?.();
    }

    /// Run the closes in order, returns the handles to release in order: the released and the closed ones. An object
    /// that throws on its close is released all the same, the effects after it still run.
    apply(effects: readonly core.HandleEffect[]): number[] {
        for (const effect of effects) {
            if (effect.type !== 'close') continue;
            try {
                this.close(effect.handle);
            } catch (e) {
                console.warn(`the close of the handle ${effect.handle} failed`, e);
            }
        }
        return effects.map(effect => effect.handle);
    }

    /// The number of objects in the table
    get size(): number {
        return this.objects.size;
    }
}
