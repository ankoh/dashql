/// Load the app again. A host that offers `reload` loads it in a new web view: on iOS the web process keeps the
/// memory of the stopped engines across a `location.reload()`, and after about three reloads no engine starts
/// (docs/wip/tauri_migration.md, phase 5). Every other host reloads the tab. If the host fails, the tab reloads.
export function reloadPage(scope: typeof globalThis = globalThis): void {
    const reload = scope.dashqlHost?.reload;
    if (reload === undefined) {
        scope.location.reload();
        return;
    }
    reload().catch((error: unknown) => {
        console.error('The host could not load the page again', error);
        scope.location.reload();
    });
}
