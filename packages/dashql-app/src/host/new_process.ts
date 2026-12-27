/// The page between two loads, its COOP differs from the one of the app (_headers)
const NEW_PROCESS_PAGE = '/static/new_process.html';

/// Load a reloaded page again in a new web process if the engine got no memory. Returns false if it doesn't.
///
/// Safari of iOS keeps a page in its web process across a reload, and the process keeps the memory of the stopped
/// engines: after a few reloads the 4 GiB maximum of the next engine no longer fits, "RangeError: Out of memory". A
/// navigation to a page with another Cross-Origin-Opener-Policy moves to a new process, so the page goes through
/// new_process.html and back. It comes back with a navigation, not a reload: a page without memory in the new process
/// shows its error. The native hosts load the page in a new web view instead, see reload_page.ts.
export function loadInNewProcess(error: unknown, scope: typeof globalThis = globalThis): boolean {
    const message = error instanceof Error ? error.message : String(error);
    if (!/\bout of memory\b/i.test(message)) return false;
    // The policy only applies to top-level pages
    if (scope.dashqlHost !== undefined || scope.window !== scope.window.top) return false;
    const [navigation] = scope.performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
    if (navigation?.type !== 'reload') return false;
    const { pathname, search, hash } = scope.location;
    scope.location.replace(`${NEW_PROCESS_PAGE}#${encodeURIComponent(pathname + search + hash)}`);
    return true;
}
