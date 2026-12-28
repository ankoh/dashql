# Tauri migration

DashQL's native host moves from Electron to Tauri v2, first on macOS (replacing `packages/dashql-native`), then the
same host goes to iOS. This document is the plan, written for a coding agent on a Mac with Xcode. Read first:

- [../design/tauri_origin.md](../design/tauri_origin.md): how the app serves itself, as decided. It covers
  `https://127.0.0.1:47823`, a certificate made and pinned at every launch, and the trust hook. This plan doesn't
  repeat it.
- [../reports/tauri_results.md](../reports/tauri_results.md): what was measured on macOS 27.2.1 and the iOS 27.1
  simulator. [../reports/tauri_experiments.md](../reports/tauri_experiments.md) defines the experiments E1–E8. The
  probe harness of those runs is in `~/dashql-experiments/` on the Mac that ran them. Its `tauri-probe/` has working
  code for the server, the hook, the `host` command and the capability.
- [../design/electron.md](../design/electron.md): the host being replaced.
- [../design/agent_integration.md](../design/agent_integration.md): the agent integration that has to come along.
- [../agents/build_bazel_targets.md](../agents/build_bazel_targets.md): every build and test is a Bazel target.

Rules of the work:

- Land each phase in steps that keep Electron working, until phase 4 deletes it.
- Nothing is posted outside the repo: no GitHub issues or comments, no upstream PRs, no bug reports. Anything meant
  for outside goes into a report for the user.
- Don't lower the engine's 4 GiB memory maximum to make something pass. A refusal is a result.

## Progress

- **Phase 0:** done. `packages/dashql-tauri`: the loopback server, the certificate and pin per launch, the trust
  hook, `:startup_smoke_test`, `:trust_attack_test`. The renderer is `//packages/dashql-app:native_bundle` (Vite
  mode `native`), shared with Electron.
- **Phase 1:** done. `dashqlHost`, `packages/dashql-app/src/host/tauri_bridge.ts`, with the drag regions of the
  window (WebKit has no `-webkit-app-region`).
- **Phase 2, done:** `fs.*` and the folder grants, `claimWorkbookFolder`, `openDirectory`, `openExternal`,
  deep links, `setColorScheme`, `onFlush` (src/flush.rs: the close of the window and the quit through
  `applicationShouldTerminate:`, `:lifecycle_test`). The traffic lights sit where Electron puts them. Like Electron,
  the app outlives its window on macOS and a click on the Dock opens it again. `oauthLoopback`
  (src/oauth_loopback.rs, desktop only; the bridge leaves it out on iOS, phase 5).
  `nativeProxyRequest` (src/native_proxy.rs calls `route_proxy_request` of packages/dashql-native/proxy directly).
  IPC measured: invoke returns results as evaluated scripts, 3 MiB/s for a file, so `nativeProxyRequest`,
  `fs.readFile` and `fs.writeFile` carry their bytes over `POST /__dashql/host` of the loopback server (src/host_bytes.rs,
  a token per launch through `host.bytes`), 430–850 MiB/s. The numbers are in the results report.
  `updates` (src/updates.rs, `tauri-plugin-updater` from Rust, desktop only): the feed of a channel, the minisign
  check, never a downgrade, `install` flushes the page, swaps the bundle and restarts; a download that isn't installed
  is installed at the quit. `:updates_test` serves its own feed, signs with its own key and swaps a bundle of its own
  (`--test-update-feed`, `--test-update-pubkey`, `--test-update-executable`). The releases are checked with
  `MACOS_UPDATE_SIGNING_PUBLIC_KEY` (key id 5BC595B3E0B8F031), only by a packaged app: the bare binary of Bazel looks
  for no updates, as in Electron, unless `DASHQL_ENABLE_DEV_UPDATES` is set.
  Packaging: `:mac_package` (scripts/package_macos.sh) stages a universal `DashQL.app` (lipo of both architectures)
  with the renderer, the icon, the `dashql` command and an Info.plist with `CFBundleURLTypes` `dashql` and the version as
  `DashQLVersion`, which the app reads at start (src/system.rs; the bare Bazel binary stays `0.0.0`, the smoke report
  prints the version). It is signed with `CSC_NAME` and notarized like Electron, else signed ad hoc, and gives a dmg,
  a zip for Squirrel.Mac (phase 3) and the `.app.tar.gz` of the updater. With `MACOS_UPDATE_SIGNING_KEY` it adds the
  `.sig` and the `latest.json` of the channel, one entry `darwin-universal`. `:sign_update` (signing/) makes the key
  and signs, in the format of `tauri signer`.
- **Phase 2, done:** `agent`. `agent/` is the Rust port of `src/agent/` of Electron without Tauri, the crate
  `agent_host`: `readers.rs`, `server.rs` (the `/v1/call` server: the token, 16 MiB, 401, 409, 413), `harness.rs` (one
  process group per run, SIGTERM then SIGKILL after 3 s, the `PATH` of the login shell) and `host.rs` (the turns, the
  folders, the conversations), with the tests of Electron ported (`:agent_host_unit_test`, `:agent_host_test` against
  the real `dashql`) and Clippy on Linux (`:clippy_test`). `src/agent.rs` binds it to the page: `agent.attach` gives
  the Channel of the events and calls, `agent.writeFile` goes over the bytes route; a page that loads again and the
  quit stop its turns. The app gets `dashql` from `Resources/bin/dashql` or `--dashql-cli=` (`:run`, `:run_dev`).
  `:agent_app_test` asks in the real app through the bridge, the agent provider of the page answers the call of
  `dashql`.
  `//tests/agents` runs against both hosts: `:agent_driver` is the Rust host over stdio, `*_tauri` the tests on it.
  `codex_sandbox_test_tauri` passes like the Electron one; both `claude_code_sandbox_test`s time out on this Mac, whose
  managed settings of Claude Code force Bedrock over the `ANTHROPIC_BASE_URL` of the fake model.
- **Phase 2, done:** releases beside Electron. `macos_tauri` of build_trusted.yml imports the p12 of `CSC_LINK` into a
  keychain of the run, takes its Developer ID identity as `CSC_NAME`, and builds `:mac_package` signed, notarized and
  with the feed (`MACOS_UPDATE_SIGNING_KEY` and `_SECRET`). `//tools/pack publish --tauri-package-dir` takes the
  folder of `:mac_package`, `DashQL-<version>-universal.{dmg,app.tar.gz,app.tar.gz.sig}` and `latest.json`: they go to
  `releases/<version>/` beside the folders of Electron, the feed, checked for the version and the signature and pointed
  at the archive, to `channels/<channel>/macos/latest.json` after every immutable file. Electron reads only its
  `latest-mac.yml`, and the metadata of the release, which the download links of the website read, stays Electron's
  unless the channel enables the phase 3 handoff. An unsigned build has no feed, publish.yml leaves it out unless the
  handoff is enabled, in which case publishing fails.
- **Phase 2, open:** the first signed run of CI (the keychain import is untested outside of it), then an update from
  one published Tauri build to the next.
- **DashQL Dev:** the pointer dev publishes the Tauri host alone to the channel dev (`on_push_dev.yml`, signed). A
  version of that channel (`0.0.21-dev.125.g<commit>`, bazel/versioning.bzl) is packaged as `DashQL Dev.app`, bundle
  `app.dashql.dev`, scheme `dashql-dev`, and runs as an edition of its own (src/edition.rs): port 47824 and with it its
  own storage, the data folder `DashQL Dev`, beside DashQL. It updates only from `channels/dev/macos/latest.json` and
  installs any version that differs from its own, since dev can move back. Open: the first published dev build and an
  update back to an older commit.
- **Phase 3, enabled for latest:** the handoff, see below, tested from the real Electron app to the real Tauri app on
  unsigned builds. `on_push_main.yml` opts into `handoff_electron`; latest releases offer the universal Tauri dmg for
  download and have no Electron app. Stable stays on Electron. Open: the Squirrel swap on signed builds and the stable rollout.
- **Phase 5, in progress:** the same crate builds for the simulator and devices (`//bazel/platforms:aarch64_ios_sim`,
  `:aarch64_ios`; `:app_ios_sim` in a configuration of its own). `agent`, `updates` and `rfd` are macOS only in
  BUILD.bazel. The host injects `__DASHQL_TAURI_HOST__` with the members it offers (`BRIDGE_MEMBERS` of src/lib.rs),
  and the bridge leaves out the others: iOS has no `agent`, `dragRegions`, `oauthLoopback`, `openDirectory`
  or `updates`, but it has `reload`. The bridge names the platform as `platform`: `macos` for the host with
  `dragRegions` (the desktop host builds for macOS only), `ios` for the other. src/js_dialogs.rs shows
  `window.confirm` of the page as a UIAlertController. `reloadPage()`
  (packages/dashql-app/src/host/reload_page.ts) replaces `location.reload()` everywhere: with `reload` the host
  flushes the page, destroys the web view and opens a new one.
  Data goes to `$HOME/Library/Application Support/DashQL` of the container, since Tauri's data dir is unknown on iOS.
  `openExternal` opens through UIApplication. The flush runs on `Suspended` (`applicationWillResignActive`) in
  background time. A start that fails doesn't exit: src/start_error.rs shows the reason in a window of its own, from
  a data URL (tauri's `webview-data-url`). `:run_ios_sim` and `:ios_sim_smoke_test` (scripts/ios_sim.sh) assemble the
  bundle with Bazel and no Xcode project. They launch with `simctl launch --console-pty`: main.rs calls `run()`, not
  the `start_app()` of tauri's mobile entry point, which would redirect stdout, so the output of the app reaches the
  console and the tests read it as on macOS.
  `:ios_sim_reload_test` loads the page five times more in new web views (`--smoke-reloads=`). The deployment target
  is iOS 27.0 (`--ios_minimum_os` of .bazelrc): the simulator runtime of iOS 27.1 runs only the iPhone Duo. On iOS
  the resources are the folder of the binary, Tauri's resource dir is unknown there. The page fills the screen: the
  scroll view of the web view gets no safe-area insets (`fill_screen` of src/system.rs), and the viewport of
  index.html has `viewport-fit=cover` and `maximum-scale=1.0`, so the page pads by `env(safe-area-inset-*)` itself
  and iOS doesn't zoom into a focused editor. Xcode 27 has no Simulator.app;
  its simulators show in DeviceHub.app.
  The simulator bundle includes `AppIcon`: the full-bleed iOS artwork of the checked-in asset catalogs in
  `misc/logo-dashql-glyphs`, compiled with `actool` for iPhone and iPad. The simulator app is DashQL with the regular
  artwork; the device package takes the DEV badge for a version of dev.

## Why, in short

Tauri was the desktop host from 2024-02 to 2026-08 (`git show 8a86a0350^`). It was dropped because WKWebView had no
memory64 and the custom-scheme page wasn't cross-origin isolated. hyperdb-wasm is wasm32 now (0.0.27500, which `main`
pins), so memory64 is gone as a blocker. Isolation is solved by serving over loopback HTTPS (the design doc). The
cost back then was Tauri's ACL: one capability file edited about 15 times, and ACL generation under Bazel that
embedded an empty ACL and cached it remotely (`5ddad9274`, `e67c4b470`, `e70f12704`). The design below avoids that.

Decided by the user:

- Tauri replaces Electron on macOS, then the same host goes to iOS.
- Existing Electron users get the Tauri app through the auto-updater, with their data.
- iOS has no agent at first: it shows the notice that the web shows.

## Principles

1. **One bridge, by capability, not by host.** The page sees `globalThis.dashqlHost`, typed in
   `packages/dashql-app/types/host.d.ts`. A host leaves out the members it lacks (`agent`, `updates`,
   `oauthLoopback`, `openDirectory`), and the app treats an absent member as the web does.
2. **The page reaches exactly one Tauri command.** Every bridge method goes through `host(op, args)`. Pushed events
   (deep links, update status, agent events and calls, flush) come over the `tauri::ipc::Channel` of the op that
   attached them (`deepLinks.attach`, `flush.attach`, `updates.attach`), one Channel per attach: Rust numbers the
   messages of each Channel from 0, two on one callback held each other's messages back. The page invokes no plugin
   or core command, and `withGlobalTauri` is false.
   - The one capability is added at run time (`app.add_capability`) with `remote.urls` = the origin and the
     permission `allow-host` only, from `tauri_build::AppManifest::new().commands(&["host"])`.
   - A `Channel` needs no permission (E7.3). It has to be a required argument, not an `Option`.
   - A new feature is a new `op` in Rust, never a new ACL entry.
3. **Plugins only from Rust, as few as possible.**
   - Deep links: `RunEvent::Opened`.
   - Dialogs: `rfd`, macOS only.
   - Opening URLs: `open` on macOS, `objc2` on iOS.
   - Updates: `tauri-plugin-updater`, called from Rust.

   No plugin permission is referenced. `build.rs` fails on any `tauri_build` error.
4. **Host logic in Rust.** Tauri has no Node, so the TS of the Electron main process (`packages/dashql-native/src/`)
   is ported, with its tests. The native proxy is Rust already (`packages/dashql-native/proxy/`, `proxy_router.rs`)
   and is called directly, without N-API and the utility process.
5. **The renderer is a resource, not embedded.** The app serves the bundle from its resources with its own server
   (the design doc). Tauri's `frontendDist` is a stub page (`about:blank` first, then the origin), so the 110 MB of
   the engine don't go through `generate_context!`.

## Phase 0: the shell in the repo

`packages/dashql-tauri/`:

- A crate with a `lib.rs` (`#[cfg_attr(mobile, tauri::mobile_entry_point)]`), a `main.rs` for desktop, and a
  `tauri.conf.json`. The identifier is `app.dashql`, as in `electron-builder.yml`.
- The loopback server, as in the design doc:
  - it binds in `setup`, before any window, on `127.0.0.1:47823`;
  - a certificate in memory per launch (`rcgen`), served with `rustls`;
  - only `GET` and `HEAD` of bundle files, with paths checked like `resolveAppRequest` of `app_protocol.ts`;
  - the headers COOP, COEP, CORP, nosniff, the CSP of `app_protocol.ts`, and `Cache-Control: no-store`.
- The trust hook (`class_addMethod` on the delegate's class, set the delegate again, pin check). The app refuses to
  start when `respondedBefore` is true.
- **Port taken:** on macOS, a native alert that names the edition's port and mentions the iOS Simulator, then exit.
  Smoke and test-control runs print the error and exit without a dialog. On iOS an app must not quit, so it shows a
  native error view instead of the webview.
- The `host` command with `startup.report`, and the one capability.
- The renderer: the bundle of `//packages/dashql-app:native_bundle` (Vite mode `native`), shared by
  both hosts while Electron lives.
- An explicit `--smoke-test` argument prints the startup result `__DASHQL_STARTUP__` to stdout:
  `embeddedDatabase === 'hyperdb-wasm'`, `crossOriginIsolated`, and the hook state. Then the app exits. Don't use an
  environment variable for this.
- `pnpm dev` keeps the Vite dev server (`http://localhost:9002`). The development build (the cargo feature
  `dev_origin`, `:app_dev` and `:run_dev`) grants `host` to that origin too.

Tests (Bazel, `target_compatible_with` macOS):

- `:test`: the pin decision. The pinned leaf is accepted, another leaf is cancelled, and other hosts, ports and
  methods get default handling. Also the path checks of the server.
- `:startup_smoke_test`: the real app, with the same pattern as `//packages/dashql-native:startup_smoke_test`.
- `:trust_attack_test`: two runs.
  - A wrong pin at start: nothing loads.
  - A server swapped mid-session with another certificate gets 0 requests while the page starts imports, workers and
    an engine.

  The switches it needs (release the port on request, a pin given on the command line) exist only under a cargo
  feature for tests.
- All three run in the `macos_electron_arm64` job of `.github/workflows/build_trusted.yml`, on `macos-26`. That's an
  older macOS than the experiments ran on, so its first green run also sets the minimum macOS version.

Done when the smoke test and the attack test are green locally and in CI, and a manual run shows OPFS surviving a
relaunch.

## Phase 1: a host-neutral bridge (Electron keeps shipping)

- Renames:
  - `dashqlElectron` → `dashqlHost`
  - `DashQLElectronBridge` → `DashQLHostBridge`
  - the startup `host` field: `'electron' | 'tauri' | 'web'`
  - `isNativeHost()` of `packages/dashql-react/src/dom/app_host.ts` checks `dashqlHost`
  - `ELECTRON_FILE_SYSTEM` (`packages/dashql/src/platform/electron_fs.ts`) → `NATIVE_FILE_SYSTEM`, same ops
- The members iOS lacks become optional. The switch points stay where they are:
  - `host/runtime_provider.tsx`
  - `host/http/http_client_provider.tsx`
  - `host/events/event_listener_provider.tsx`
  - `host/version/version_check.tsx`
  - `agent/agent_provider.tsx`
  - `config/color_scheme.tsx`
  - `oauth/app_oauth_flow.ts`
- `packages/dashql-app/src/host/tauri_bridge.ts` builds a `DashQLHostBridge` over `invoke('host')` and the
  `Channel`, and installs it as `globalThis.dashqlHost` before the app boots. The Electron preload provides the same
  object.

Done when:

- the app tests pass;
- the typecheck passes (`:tsc` with `--output_groups=typecheck`; a plain build skips it);
- ESLint passes;
- the Electron `:startup_smoke_test` is still green.

## Phase 2: the macOS host, member by member

Each member is ported from `packages/dashql-native/src/`, with its tests, into `packages/dashql-tauri/src/`:

| Member | Electron | Tauri |
|---|---|---|
| `fs.*`, folder grants, `claimWorkbookFolder` | `main.ts` `dashql:fs`, `folder_grants.ts`, `atomic_write.ts` | `fs.rs`, the same `<appData>/DashQL/folder-grants.json` |
| `openDirectory` | the dialog in `main.ts` | `rfd` |
| downloads of the page (`<a download>` of a blob, `downloadFile` of dashql-react) | Electron's default: a save dialog | `on_download` of the window with a modal `rfd` save panel; without a handler wry cancels every download. iOS has none yet |
| `openExternal` (https only) | `main.ts` | `open` |
| deep links | `deep_link.ts` `DeepLinkQueue` | `RunEvent::Opened`, the same queue, `CFBundleURLTypes` `dashql` |
| `nativeProxyRequest` | `native_proxy.ts`, a utility process, N-API | a direct call of `proxy_router` |
| `oauthLoopback` | `oauth_loopback.ts` | a server on `127.0.0.1` (plain HTTP like today, it only receives a redirect) |
| `onFlush` | `dashql:flush`, 5 s | `WindowEvent::CloseRequested` and the quit (`applicationShouldTerminate:`, `flush::quit`) are held until the page answers, at most 5 s; `RunEvent::ExitRequested` is only prevented, the app outlives its window |
| `setColorScheme` | `nativeTheme` | `Window::set_theme` |
| `updates` | `updater.ts`, `update_feed.ts` | `tauri-plugin-updater`, feed `get.dashql.app/channels/<ch>/macos/latest.json` |
| `agent` | `agent/agent_host.ts`, `agent_server.ts`, `harness.ts`, `readers.ts` | a Rust port (below) |

The agent port is the largest piece:

- `tokio::process`, one harness per question, in its own process group, with the `PATH` of the login shell.
- The `127.0.0.1` `/v1/call` server, with its token, the 16 MiB cap, and the 409 and 413 answers.
- The readers of the three harness streams, with their tests.
- The `dashql` CLI and `packages/dashql-cli/src/commands.rs` stay as they are.
- `//tests/agents`, which today runs `AgentHost` compiled without Electron, moves to the Rust host.

**Measure IPC.** From the `https://` origin, Tauri's `ipc://` fetch fails and every invoke goes through postMessage
(E7.3). Measure `nativeProxyRequest` (gRPC and HTTP streams) and `fs` reads of large files. Only if postMessage is too
slow, carry those bytes over the loopback server, behind a token per launch that the page gets through `host`. Write
the numbers into the results report either way.

**Packaging:**

- One universal package, signed and notarized with the same Developer ID (`docs/misc/build_signing.md`, the
  `CSC_*` and `APPLE_API_*` secrets). Bazel builds the bundle itself, `tauri build` isn't needed.
- `.app.tar.gz` with a minisign signature for the updater.
- `//tools/pack` publishes it next to the Electron artifacts.

Done when every member works by hand: folder sync, Salesforce OAuth, Trino OAuth, deep links, updates from a test
channel, and an agent question with Claude Code. The ported Rust tests and `//tests/agents` against the Tauri host
must pass.

## Phase 3: the handoff from Electron, with the users' data

The workbooks, connections, results and manifest live in the OPFS of `app://bundle`, in Chromium's profile, which
WKWebView can't read. Native folders, `folder-grants.json` and `agent/workbooks/*` are plain files under
`<appData>/DashQL` and carry over as they are: the `userData` of Electron is the `data_dir()/DashQL` of the Tauri host.
Nothing else persists outside the OPFS tree (`KeyValueStorage` is the `sessionStorage` of a tab, gone at a restart).

- **The decision in the core.** `workbook_format/handoff.rs` of `dashql-core-storage` (bindings `planHandoffExport`,
  `planHandoffImport`) decides which files go and whether to import. The tree of `storage_root.ts` goes, without
  `instances/`, `exports/`, `tests/`, `logs/`, the instance folders `dashql-workbook-<uuid>/` of earlier versions,
  the `.crswap` files of Chromium and the stored results `workbooks/<id>/results/`: they can be large, and a script
  without its result runs again. The marker `complete.json` (`format`, `appVersion`, `storageVersion`, the files with
  their sizes) is written last. An import needs a marker and no manifest in the OPFS. It refuses a newer `format`, a newer `storageVersion` and
  a path it wouldn't export, and it writes `dashql-manifest.json` last, so a broken import starts over.
- **Electron N**, the handoff release, ships normally first. Before each check its updater asks for
  `channels/<ch>/macos/<arch>/handoff-mac.yml` with a HEAD request. If the file is there, the updater reads it (channel
  `handoff`) instead of `latest-mac.yml` and its statuses carry `handoff: true`. A download sets
  `autoInstallOnAppQuit` to false for a handoff update, and from its start no check configures the feed again: a quit
  doesn't install and the next start downloads again. With the update downloaded, "Restart" (`relaunch` of
  `host/process.ts`):
  1. stops the writers of the window, the AppOwnershipGate as for a hand-over, and the page takes no more input;
  2. copies the files through `exportStorageHandoff` (`platform/storage/storage_handoff.ts`), in chunks of 16 MiB,
     over the IPC of Electron (`handoffExport`, `src/handoff.ts`: below `<userData>/handoff/` only, the chunks in
     order, each synced), then the marker. The button shows the share copied;
  3. installs. `installUpdate` refuses a handoff update until a copy completed in this launch. If the copy fails, the
     page logs it and loads again, and Electron stays. Squirrel stages the update only now: if that fails, Electron
     starts again with the storage it had (`onInstallFailed` of `src/updater.ts`).
- **Feeds.** Electron reads `latest-mac.yml`, N also `handoff-mac.yml`, the Tauri host `channels/<ch>/macos/latest.json`.
  The Tauri files are named `DashQL-<version>-universal.*`, so none overwrites another in `releases/<version>/`.
  `//tools/pack publish --tauri-handoff` uploads the universal zip of `:mac_package` and writes
  `handoff-mac.yml` for both architectures (the arm64 filter of electron-updater keeps a file without `arm64` in its
  name) after the immutable files, with `minimumSystemVersion: 25.0.0`. electron-updater compares it with
  `os.release()`, the Darwin version, and macOS 26 is Darwin 25. An older macOS stays on N. The input
  `handoff_electron` of publish.yml, off by default and enabled by `on_push_main.yml` for latest, passes the flag.
  It is one-way per channel: pack never removes `handoff-mac.yml`, so once a publish wrote it, a later publish
  without the flag leaves it at an older Tauri release that Electron N and later don't take (no downgrades) and the
  Electron apps of the channel get no update. With the handoff enabled the download metadata lists the universal
  Tauri dmg for both architectures; otherwise it keeps the Electron dmgs. A release with the handoff has no Electron app
  (pack refuses both): electron-updater takes only a newer version, an Electron app of the version of the handoff shows
  "up to date" and never hands off. `latest-mac.yml` stays at N, the last Electron release of the channel, so versions
  before N update to N, then hand off: from N-2 that's two hops. For stable that means one Electron release with the
  handoff code first, then the handoff from the next version on. No `latest-mac.yml` may ever
  point at a
  Tauri zip, since Squirrel would swap the bundle without the copy. The Tauri dmg isn't offered for download before
  `handoff_electron` is on, for the same reason.
- **The swap.** Squirrel.Mac should accept the Tauri bundle because the bundle id `app.dashql` and the team match (its
  designated requirement). That can only be verified with two signed builds.
- **The Tauri app's first start.** The StorageProvider runs `importStorageHandoff` before `migrateStorage`, under the
  lock of the manifest. The host reads the folder (`handoff.readMarker`, `handoff.readFile` over the bytes route,
  `src/handoff.rs`: below `handoff/` only, no links). After the import the host renames the folder to
  `handoff-imported/` (or `handoff-imported-<n>`), not deleted. Then `migrateStorage` runs as usual. Migration steps and
  old-format fallbacks stay. An error goes to the page of a failed migration.

Done in code: the core, both hosts, the page, pack and publish.yml, with unit tests (`dashql-core-storage`,
`//packages/dashql:test_platform_node` with `node_storage_handoff.node.test.ts`, `dashql-native` `handoff.test.ts`,
`dashql-tauri` `handoff.rs`, `tauri_bridge.test.ts`, `app_ownership_gate.test.tsx`, `//tools/pack:test`).
`//packages/dashql-tauri:handoff_test` runs both real apps on one data folder: the Electron app
(`--handoff-export-test`, unpackaged only, an updater that reports a downloaded handoff) fills its storage with a
file of several chunks and a stored result, relaunches through the version overlay and copies the storage; the Tauri
app then has every file with the same bytes but the result, the grant of a native folder and the files of the agents.
`handoff_electron` is enabled for `latest` by `on_push_main.yml`; `stable` stays on Electron.
Open: the Squirrel swap, which needs signed builds, from N and from N-2 (two hops), then the stable rollout.

## Phase 4: delete Electron

After N's handoff has been out for a while:

- Remove the Electron host of `packages/dashql-native` (main, preload, N-API wrapper, utility worker,
  electron-builder) and the `electron` Vite mode.
- Decided by the user: `packages/dashql-tauri` then replaces it and is renamed to `packages/dashql-native`. The native
  proxy (`packages/dashql-native/proxy`, which the Tauri host calls directly) stays and moves into the renamed
  package, without its N-API wrapper. The Bazel labels `//packages/dashql-tauri:*` become `//packages/dashql-native:*`.
- N, the handoff release, is built from the Electron code before it goes; its tag keeps it buildable.
- Rewrite `docs/design/electron.md` as `docs/design/tauri.md` (the bridge, the one command, the handoff), linking
  `tauri_origin.md`, and update the AGENTS.md index.
- Keep `handoff-mac.yml` and N published for late updaters. `latest-mac.yml` stays at the last Electron release, as it
  does since the handoff of the channel; `pack vacuum` keeps every version that a channel file points to, so that release stays
  downloadable however many Tauri releases follow.

## Phase 5: iOS

What landed is in the progress above: the same crate, the members iOS lacks, `reload` in a new web view, the
simulator targets. Decided by the user: iOS has no agent at first, the bridge has no `agent` and the composer shows
the notice of the web, with its link to the download for macOS. Salesforce OAuth goes through `openExternal` and the
`dashql://` deep link; Trino's loopback OAuth isn't available and shows a notice. The engine keeps its 4 GiB maximum.

Open:

- **TestFlight, wired but not run yet:** the portal and the secrets are done, `ios` of build_trusted.yml builds
  `:ios_package` (scripts/package_ios.sh, DashQL from main, DashQL Dev from dev) and `testflight` of publish.yml uploads
  it ([../misc/ios_signing.md](../misc/ios_signing.md)). Written on Linux: the first runs on dev test the device
  build, the bundle without Xcode, the signature and the validation of App Store Connect.
- **CI:** the smoke and reload tests in the simulator on main and nightly.
- **Needs a real iPhone** (none was available for the experiments). The internal TestFlight builds are the way onto a
  phone, there is no development profile. Check these by hand on the first one and record them in the results report:
  - which ATS keys are needed (none in the simulator);
  - the listener while suspended;
  - DashQL and DashQL Dev side by side (ports 47823 and 47824);
  - memory on the smallest supported device;
  - whether iOS shows the local network prompt.
- A note on the memory that stopped engines keep in the web process (E6), for the user to pass on to hyperdb-wasm.

## Per WebKit release

For each WebKit release (macOS and iOS, betas included):

- Rerun E2 and E7.1 of the experiments: the custom scheme with and without the shim, and a DIP variant of E2 once
  WebKit ships DIP.
- Add the results to the results report.
- When a custom-scheme page gets the `SharedArrayBuffer` global without the shim, switching back to `tauri://`
  becomes a plan of its own. The server and the hook go away, IPC is back on `ipc://`, and the OPFS moves to the new
  origin with the handoff code of phase 3.

A weekly CI run on the newest macOS image repeats the smoke and attack tests.

## Open risks

- A program holding port 47823 means the app can't start. It's a clear failure, never a takeover.
- A wry update that brings its own challenge method stops the app at start (`respondedBefore`) and needs a review.
- The bytes route is a second way into the host. It answers only the allowed origins with the token of the launch,
  but another local process that learned the token could call it; the token lives only in the page and the host.
- Memory on real iOS devices may be worse than the simulator's 3 engines per process.
- The Rust port of the agent host is the largest piece of work.
