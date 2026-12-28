/// The name of the web lock that guards the manifest
export const OPFS_MANIFEST_LOCK = 'dashql-manifest';
/// The name of the web lock that guards the workbook tree
export const OPFS_WORKBOOK_TREE_LOCK = 'dashql-workbook-tree';

/// The latest operation under each lock of a platform without web locks, the next operation chains onto it
const lockChains = new Map<string, Promise<void>>();

/// Run an operation exclusively under a web lock, across the tabs that share the OPFS root. A platform without web locks
/// chains the operations under a lock instead.
///
/// Every write of the manifest is a read-modify-write, so concurrent writers (workbook registry updates, app settings,
/// connections, migrations) would otherwise lose each other's updates, and a change of the workbook tree reads and
/// writes several folder files.
export function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (locks != null) return locks.request(name, fn);
    const result = (lockChains.get(name) ?? Promise.resolve()).then(fn, fn);
    lockChains.set(name, result.then(() => { }, () => { }));
    return result;
}
