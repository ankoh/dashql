# Native File Synchronization

DashQL native workbooks live in user-owned directories. DashQL writes scripts and attachments to
those directories through the debounced storage writer of the runtime (`StorageWriter` of
`packages/dashql-core-storage/src/storage/writer.rs`); users and external tools may also edit the
same files. Native file synchronization detects those external changes and offers to reload them into
the running application without reopening the workbook.

The folders are not watched. Filesystem events are unreliable across platforms (coalesced, dropped,
lost when a watched folder is replaced, silent while the machine sleeps) and every DashQL write
would echo back as an event. Instead DashQL checks a folder at the two moments that matter: when the
window gets the focus, which is when a user returns from an editor or a terminal, and right before it
overwrites a script, which is the moment an external change would be lost.

## Goals

- Detect externally changed native scripts and attachments.
- Reload added, removed, renamed, and edited scripts.
- Preserve active connection state, query history, focus, and script identity where possible.
- Never overwrite an external change of a script without asking.
- Avoid silently discarding local debounced edits.
- Keep native concepts out of the generic storage and the workbook of the runtime.

## Non-Goals

- Synchronizing OPFS workbooks. Browser-private storage has no supported external editor workflow.
- Showing an external change while the DashQL window keeps the focus. It is picked up on the next
  focus, or when DashQL is about to write the changed script.
- Replacing connections in place from `dashql-workbook.json`. A change of the workbook file alone is detected by its
  stamp like a script; it asks when the script list or the name differ from the app, other fields (connection
  parameters, metadata) are kept by the next write, which patches the file as it is on disk. Connection identity and
  parameters require a complete connection lifecycle and are not replaced in place.
- Watching `.gitignore` or other generated and unrelated files.
- Automatic text merging. A conflict is resolved by keeping the current application state or loading
  the complete external snapshot.
- Coordinating simultaneous DashQL processes editing the same native directory. The desktop app is a
  single instance; two processes on one folder see each other's writes as external changes.

## Persisted Layout

The synchronization boundary recognizes these workbook-relative paths:

```text
dashql-workbook.json
scripts/
  <script>.sql
attachments/
```

It deliberately ignores:

```text
connections/
results/
cache/
.gitignore
<any other file>
```

The stored results of the scripts live in the mirror of the origin private file system, not in the native folder
(`workbook_results.md`). The `.gitignore` of a native folder keeps the generated files out of version control: `cache/`,
the folder of earlier versions, and `*.hyper`. The storage writer of the core decides it: with the first write of the
workbook file of a workbook it appends the missing entries (`gitignore_with_entries` of `workbook_format/layout.rs`),
the lines of the user stay. The storage of the platform only loads and saves the file (`loadGitignore`,
`saveGitignore`); a workbook of the origin private file system has none.

Workbooks don't hold a catalog. The catalog belongs to the connection and lives in the app storage;
workbook format version 7 removed the catalog copies from workbook folders. A folder that was exported
or checked in may carry the catalogs of its connections in `connections/<id>/`. They seed the
connections that are new to the app when the folder is imported and are ignored afterwards.

The runtime asks the storage of the platform for the folder of a workbook (`storage.workbookFolder`): only the
workbooks in a native folder (`NativeWorkbookFolder`) have one, and only those are checked.

## Architecture

```mermaid
flowchart TD
    F[Window focus] --> RC[Checks of the runtime]
    W[Write refused, the file changed] --> RC
    RC --> NB[FolderStamps of the runtime]
    RC --> SB[RuntimeStorage snapshot reads]
    RC --> NS[Workbook scripts reconciliation]
    NS --> UI[Live application state]
```

### Stamps

A check never reads file contents to find out whether something changed. It compares stamps: the
size and modification time of a file. The Electron bridge returns them without reading the file:

- `listFiles(dir)` lists the files of a directory with their stamps in one round trip.
- `fileStamp(path)` returns the stamp of one file, null if it does not exist.
- `writeTextFile(path, text)` resolves with the stamp of the written file, taken from the temporary file before it is
  renamed over the file: a stamp taken after the rename could be the one of another program that wrote in between.

The runtime keeps the stamps (`FolderStamps` of `packages/dashql-core-storage/src/storage/stamps.rs`): per script, by
its name in NFC and lower case, and for `dashql-workbook.json`, the stamp of its own last write or of the last
acknowledgement. A script without a stamp is known to be absent. DashQL's own writes therefore never look like external
changes, and no event correlation is needed. The restore acknowledges the folder: it takes the stamps before it reads
the files, a file that changes in between has a newer stamp and is checked again. A migration of the folder records
the workbook file it writes. Every write of a file is atomic and synced: the bridge writes a temporary file next to it,
syncs it and renames it over the file, a reader never sees a part of it.

An import that replaces a workbook with a native folder forgets the stamps of its former files once the folder is
registered (`register_native` of `runtime/imports.rs`), and writes only the workbook file that it has read. The workbook
stays blocked until the app reloads. When the import fails after the registration, every file of the folder counts as
changed outside the app: the runtime still holds the replaced version, its next write asks instead of overwriting.

Once the folder is acknowledged, a write of a script or of the workbook file passes the stamp it expects to
`NativeWorkbookFolder` (`saveScript`, `deleteScript`, `renameScript`, `saveWorkbook`), which takes the stamp of
the target file before touching it: one `fileStamp` call. A rename checks its source and its destination, so it neither
moves an external version nor replaces an external file; a rename that only changes the case or the Unicode form of a
name moves the file onto itself and checks its source only. When the stamp differs the operation fails with
`ExternalScriptChangeError` (its `fileName` is the script or `dashql-workbook.json`) and the storage writer of the
runtime:

- keeps the task at its place (a newer task with the same key supersedes it),
- blocks the workbook for the change (`BlockReason::ChangedOnDisk`), so no further write of the workbook runs,
- lists the workbook in `blocked` of the `storage` view.

The task is executed once the block ends, after the coordinator decided between the disk and the app. Files that
were never acknowledged are not checked; OPFS workbooks never are. A script write never creates a missing workbook
folder, e.g. one that was moved: it fails with `WorkbookFolderMissingError`, the writer stops retrying it and the
storage writer view of the app offers to discard it.

### Coordinator

The checks are a service of the runtime of the core (`packages/dashql-core-bindings/src/runtime/external.rs`):
`checkWorkbookFolders(workbookIds)` queues checks, they run one at a time and a request for a workbook that is queued
already is dropped. The storage of the platform names the folder of a workbook (`storage.workbookFolder`, the
`NativeWorkbookFolder` of a native workbook) with its stamps. The runtime resolves the scripts of a folder that changed
against its connections (`resolve_workbook_scripts` of the crate): a connection that only the workbook file names joins
the runtime from its copy and leaves it again unless the reload is applied. When the scripts differ from the app, the
`storage` view asks the question (`externalChanges`: the workbook, the number of the question, whether the app holds
writes that a reload discards) and the check waits for `answerExternalChange(workbookId, prompt, reload)`.

`NativeWorkbookSync` in `packages/dashql-app/src/workbook/persistence/native_workbook_sync_react.tsx` is mounted once
in the desktop app. It asks the runtime to check

- once for every workbook that enters the list of the workbooks,
- every workbook when the window gets the focus,
- a workbook that is blocked because a write found a changed file (`blocked` of the `storage` view),

and asks every question of the view once with `window.confirm`, which both hosts show as a native dialog: OK reloads,
Cancel keeps the version of the app.

### Domain Reconciliation

The reconciliation is Rust: `Workbook::matches_stored_scripts` and `Workbook::replace_from_storage` of
`packages/dashql-core-runtime/src/workbook.rs`, applied by `Workbooks::replace_from_storage` of the bindings.

- `matches_stored_scripts` compares the files in their order, their connections, their unresolved connections and
  their texts.
- `replace_from_storage` applies the stored scripts and writes nothing back. The first script of a name wins.
- A script that stays at its file name on its connection keeps its session and its queries. A script that moved to
  another connection gets a new session in the catalog of that connection and keeps its key.
- Every new session is created before anything changes, a failure leaves the workbook as it is.
- A changed text drops the staged diff. Any change outdates the analyses of all scripts, they analyze again when an
  editor, a run or the diagnostics need them.
- The selection is a state of the app (`workbook/scripts/script_selection.ts`): it stays with its script key, and
  falls back to the first script when its script is gone.

## Check Protocol

```mermaid
flowchart TD
    E[Check requested] --> P[Block the writes of this workbook]
    P --> S[Await in-flight writes]
    S --> T[List stamps of scripts, attachments and workbook file]
    T --> A{Attachment stamps changed?}
    A -->|yes| M[Reload workbook file, mirror attachments, refresh list]
    A -->|no| X
    M --> X{Stamps differ from the recorded ones?}
    X -->|no| Z[End the block]
    X -->|yes| R[Read scripts]
    R --> Q{Disk matches live state?}
    Q -->|yes| K[Acknowledge stamps]
    Q -->|no| D{User chooses Reload?}
    D -->|no| KP[Acknowledge stamps, write app version]
    D -->|yes| G{Workbook unchanged since the question?}
    G -->|no| E
    G -->|yes| C[Cancel conflicting pending writes]
    C --> U[Acknowledge stamps, apply snapshot]
    K --> Z
    KP --> Z
    U --> Z
```

A check of the runtime follows these steps for one workbook at a time:

1. Block that workbook's debounced writes (`BlockReason::Checking`). Other workbooks continue normally.
2. Await writes that already started.
3. List the stamps of `scripts/` and `attachments/` and take the stamp of `dashql-workbook.json`, three round trips
   without reading a file.
4. When the attachment stamps changed since the previous check, load the workbook file, which mirrors
   the attachments into the workbook's OPFS namespace for embedded HyperDB-WASM, and refresh the
   attachment list of the workbook file.
5. Compare the stamps with the recorded ones: those of the restore, which stamped the folder before it read it, and of
   the writes of the app since. The first check after the restore therefore finds a file that changed in between, and a
   `scripts/` folder that was missing while the restore read it and came back. A folder that was never acknowledged
   differs in every file. No difference ends the check. Otherwise read the scripts
   and the workbook file and compare the scripts and the name with the live state. If they match, e.g.
   because a tool only touched a file or changed another field of the workbook file, acknowledge the
   stamps and end the check. A scripts folder that is gone or empty while the workbook file lists
   scripts decides nothing, a later check reads it again. A workbook that another task holds is checked
   again a moment later instead of being taken as changed.
6. Ask the user whether to reload: the `storage` view holds the question until the app answers. When
   relevant local writes are pending, the dialog explicitly says that reloading discards them. The name and the
   default view of the workbook count as well, a reload takes them from the disk.
7. **Cancel** (keep current) acknowledges the stamps and writes the app version of every script that differs.
   Scripts that exist only on disk are left alone.
8. **OK** (reload) compares what the app shows, the scripts, the name and the default view, with what it showed when
   it asked. The dialog of the app blocks the page, but an edit may arrive between the question of the core and the
   dialog. The user never agreed to lose such an edit, so the check of the workbook starts over with a fresh read of
   the disk and asks again.
9. Cancel only the conflicting pending workbook writes, acknowledge the stamps, and reconcile the workbook, its name
   included.
10. End the block of the check at the end of every check, also a failed one. A check that brought the disk and the app
    in sync also ends the block of a write that found a changed file. A write that waited runs now: after Cancel it
    overwrites the acknowledged disk version, after OK it was cancelled.

The question may stay open while the window closes. The flush then keeps every held edit of a script as a recovery
copy next to it (`<name> (recovered).sql`, see [storage_layout.md](storage_layout.md)), it never overwrites the disk
version.

## Writer Coordination

The storage writer of the runtime makes every outbound write. Native synchronization adds these narrowly
scoped capabilities:

- **Blocked workbooks:** a workbook is blocked with a reason (changed on disk, a check, an import that replaces it, a
  move of its files). Blocks may overlap, each ends on its own: a check ends its own block, not the one of an open
  question.
- **Scoped pending writes:** the checks read and cancel the pending keys that a reload replaces.
- **Held writes:** a write that fails with `ExternalScriptChangeError` stays pending at its place in a blocked
  workbook, see above.

Global `flush()` (when the page hides, before a window closes) writes past no block, the writes of a blocked
workbook stay pending. Once another tab took over the app, the writer is stopped and writes nothing more. A failed
write stays pending as well and runs again after a backoff, one whose workbook folder is gone stops; the
`storage` view lists it with its last error (`failedWrites`).

Storage write keys are workbook-rooted logical paths, so conflict cancellation cannot affect
`dashql-workbook.json` or another workbook.

## Conflict Semantics

There are four relevant versions:

| Version | Meaning |
| --- | --- |
| Live state | Current connection and workbook state visible in DashQL |
| Pending writes | Newer local state scheduled but not yet persisted |
| Recorded stamps | The stamps of what DashQL last wrote or acknowledged on disk |
| Disk snapshot | Stable read taken after in-flight writes have settled |

The policies are:

- If the disk stamps match the recorded ones, do nothing. Pending writes run as usual.
- If a stamp differs but the disk matches the live state, acknowledge the stamps silently.
- If disk differs externally and there are no pending local writes, ask whether to reload.
- If disk differs externally and local writes are pending, ask whether to reload and discard only
  those conflicting pending writes.
- If the workbook is edited while the question is open, discard the decision, reread disk, and decide from
  a fresh state.
- Choosing **Cancel** makes the application version win: the differing scripts are written
  again and pending writes run.

## Failure Handling

- A failed check (e.g. a moved or deleted folder) is logged as a warning and leaves live state
  unchanged. The next focus retries it.
- The block of a check ends in all success, rejection, and failure paths.
- Taking a stamp before a write treats only a missing file as absent; any other error fails the
  write like before.
- Checks for workbooks no longer present in the registries are harmless; there is no state to replace.

Filesystem saves are not transactional snapshots. A check that reads an editor's half-written file
compares unequal and prompts; the user can keep the current version and the next focus checks again.

## Security and Permissions

The checks use the `dashql:fs` bridge (`listFiles` and `fileStamp` beside the existing operations) and
only read directories already registered as native DashQL workbooks. There is no watcher in the main
process.

## Testing

Focused tests cover:

- Detection of external edits, deletions, additions and touches by stamps, against own writes,
  renames and acknowledgements.
- Refusing writes, deletes and renames that would lose an external change.
- Unchecked writes for scripts that were never acknowledged.
- Keeping a refused write pending in a blocked workbook until the block ends, and superseding it.
- Detection of order-only and connection-only changes.
- Same-path script identity preservation and added/changed content reconciliation.

Relevant Bazel targets:

```bash
bazel build //packages/dashql-app:tsc --output_groups=typecheck
bazel test //packages/dashql-app:test_chromium
bazel build //packages/dashql-native:compile
```

## Known Limitations

- `dashql-workbook.json` changes to connections require reopening the workbook.
- Reload is snapshot replacement, not a three-way merge or per-file conflict UI.
- Stamps are process-local. The restore after a restart reads the folder as it is and stamps it.
- A stamp misses an external edit that keeps the size and lands within the modification time
  resolution of the file system after DashQL's own write (coarse on FAT and some network shares).
- An external change made while DashQL has the focus appears on the next focus or on the next write
  of the changed script.
- Every focus lists two directories of every open native workbook.

## Implementation References

- Checks: `packages/dashql-core-bindings/src/runtime/external.rs`, the dialogs: `packages/dashql-app/src/workbook/persistence/native_workbook_sync_react.tsx`
- Stamps: `packages/dashql-core-storage/src/storage/stamps.rs`, refused writes: `packages/dashql/src/platform/storage/native_workbook_folder.ts`
- Blocked workbooks, held and failed writes: `packages/dashql-core-storage/src/storage/writer.rs`
- Workbook scripts reconciliation: `resolve_workbook_scripts` of `packages/dashql-core-storage/src/workbook_format/script_connections.rs`, `Workbook::replace_from_storage` of `packages/dashql-core-runtime/src/workbook.rs`
- Electron filesystem bridge: `packages/dashql-native/src/main.ts` and `src/preload.cjs`
- Stamp tests: `packages/dashql-core-storage/tests/storage_writer_test.rs` and `restore_test.rs`, refused writes: `packages/dashql/src/platform/storage/native_storage_backend.test.ts`
- Writer tests: `packages/dashql-core-storage/tests/storage_writer_test.rs`
- Workbook scripts reconciliation tests: `packages/dashql-core-runtime/tests/workbook_test.rs`, the dialogs: `packages/dashql-app/src/workbook/persistence/native_workbook_sync.test.tsx`
