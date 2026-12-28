# Electron Host

The desktop build of DashQL is an Electron app in `packages/dashql-native`. Electron ships Chromium, which
runs HyperDB WASM: its custom protocols can return the COOP and COEP headers of cross-origin isolation, which
`SharedArrayBuffer`, shared Wasm memory and Wasm threads need. The tradeoff is distribution size and baseline
memory use.

The renderer is the same web application as https://dashql.app. It stays unprivileged and reaches native
capabilities only through a narrow preload bridge.

## Architecture

```text
app://bundle/index.html  (renderer: the web app, HyperDB WASM in Chromium)
        │ window.dashqlHost (contextBridge methods and events)
        ▼
preload.cjs  (sandboxed)
        │ IPC, every handler checks the sender frame
        ▼
main.ts  (Electron main process)
        │ utility-process messages
        ▼
native_utility_worker.ts  (Electron utility process)
        │ Node-API with binary buffers
        ▼
dashql_native_napi.node  (Rust addon, packages/dashql-native/proxy)
        ├── streaming HTTP
        └── gRPC and TLS
```

The `BrowserWindow` uses `contextIsolation`, `sandbox` and `webSecurity`, without `nodeIntegration`
(`src/main.ts`). New windows are denied and navigation away from the app is blocked. The window uses
`titleBarStyle: "hiddenInset"`; the app styles its navbar for the traffic lights of the desktop app on macOS
(`isMacDesktopHost`, which reads `platform` of the bridge, `macos` in the preload script).

### Drag regions

`data-electron-drag-region` marks what drags the window, `globals.css` turns it into `-webkit-app-region` and also
marks interactive elements and `data-electron-drag-region="false"` subtrees as `no-drag`. Electron hit-tests one
region: the box of every element with an app region in tree order, where later boxes win, and without the clip of a
scroll container. Content that scrolled out of view therefore still counts behind whatever covers it. A bar with
`no-drag` content scrolling behind it has to come after that content in the DOM, or the content cuts holes into the
bar. This is why the stripe at the top (`navbar.tsx`) and the view bar of a workbook (`workbook_views_page.tsx`) come
last. Grid placement moves them back up, and `reading-flow: source-order` with `reading-order: -1` puts them first for
the keyboard and screen readers. Firefox has no `reading-flow` and follows the DOM. `reading-flow: grid-rows` did not
reorder the focus on the live page, although it does in a minimal grid. Layers that cover a bar stay above it by going through `Portal`, which ends up after
the app.

To see the region, start an unpackaged app with `ELECTRON_DEBUG_DRAGGABLE_REGIONS=1`. Electron tints it and logs every
update with `--enable-logging`. `app_drag_regions` in `packages/dashql-app/test/browser_page_tests.mjs` checks the
bars in Chromium with an approximation of it from the DOM, which sees fewer boxes than Electron on a complex page.

The windows follow the color scheme of the app (`docs/design/app_theme.md`). The app calls
`dashqlHost.setColorScheme` with `light`, `dark` or `system` whenever the scheme of its settings changes,
including on every start. The main process sets `nativeTheme.themeSource`, which Electron does not keep across
restarts, and gives the windows the page background of the scheme, so that a window does not flash the other
scheme while the app loads.

## Application Protocol

The `app` scheme is registered before the app is ready with the `standard`, `secure` and `supportFetchAPI`
privileges, and serves the packaged renderer at the origin `app://bundle` (`src/app_protocol.ts`). The
handler:

- maps requests only into the renderer directory and rejects other hosts, credentials, ports, traversal, NUL
  bytes and backslashes,
- returns correct MIME types, including `application/wasm`,
- sets `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`,
  `Cross-Origin-Resource-Policy`, a restrictive Content Security Policy and `X-Content-Type-Options: nosniff`.

`isTrustedRendererUrl` accepts the packaged origin and, in development, the Vite dev server origin. Every IPC
handler checks the sender frame against it.

## Embedded Database

The embedded database is HyperDB WASM, as on the web. HyperDB requires Wasm exceptions with `exnref`, Wasm
pthreads (`SharedArrayBuffer` and a cross-origin-isolated page), a preallocated pthread worker pool, and
WasmFS with OPFS. Capabilities are tested, not inferred from the Electron version:
`//packages/dashql-native:startup_smoke_test` launches the app and waits for the startup result the app publishes
as `__DASHQL_STARTUP__` (`packages/dashql-app/src/app/loading/app_setup.ts`). The app is ready only after HyperDB
started, so a missing capability fails it. It runs in CI.

## Native Proxy

Remote connections that browsers cannot reach directly (gRPC, streaming HTTP without CORS) go through the
Rust addon. The renderer keeps an HTTP-shaped contract: `nativeProxyFetch`
(`packages/dashql-app/src/host/native_proxy_fetch.ts`) turns a `Request` for
`dashql-native://localhost/...` into a proxy request. `native_http_client.ts` and `native_grpc_client.ts`
build on it; there are no operation-specific typed APIs.

- The main process starts the utility process and multiplexes requests through `NativeProxyService`
  (`src/native_proxy.ts`): a ready handshake, increasing request IDs, and rejection of pending calls when the
  process exits. It sets no timeout of its own, the page sends its read timeouts with the requests. Requests are
  bounded to 64 MiB bodies, 128 headers and 8192-character header values; methods are DELETE, GET and POST;
  routes are `grpc/` and `http/`.
- The addon (`packages/dashql-native/proxy/src/napi.rs`) exports an async `route()`. The router
  (`src/proxy_router.rs`) serves `/http/streams`, `/http/stream/{id}`, `/grpc/channels` and
  `/grpc/channel/{id}/{streams,stream/{id}}`. Streams are polled in batches.
- `//packages/dashql-native:native_addon_utility_test` runs HTTP and gRPC streaming
  against loopback servers (`src/grpc_test_server.ts`).

## Platform APIs

The app detects the host at runtime: `isNativeHost` of `packages/dashql-react/src/dom/app_host.ts` checks
`'dashqlHost' in globalThis`, and providers pick the HTTP, gRPC and event-listener adapters accordingly. The bridge type is declared in `packages/dashql-app/types/host.d.ts`.

| Capability | Implementation |
|---|---|
| Single instance | `app.requestSingleInstanceLock()` |
| Deep links | `dashql://` registered as protocol client and in `CFBundleURLTypes`; `open-url`, `second-instance` and cold-start argv go through `src/deep_link.ts`. It accepts `dashql://localhost`, `https://dashql.app`, `https://stable.dashql.app`, `https://dev.dashql.app` and `http://localhost:9002` links with exactly one `data`, `zip` or `workbook` parameter (legacy `session` and `notebook`), up to 64 KiB. `DeepLinkQueue` buffers links until the renderer asks for them. |
| Dialogs | `dashql:open-directory`; the page asks with `window.confirm` |
| Filesystem | `dashql:fs` (exists, fileStamp, listFiles, mkdir, readDir, readFile, readTextFile, remove, rename, stat, writeFile, writeTextFile) for absolute paths without NUL; `fileStamp`, `listFiles` and `writeTextFile` return sizes and modification times; app wrapper `platform/native_fs.ts` |
| Folder grants | `dashql:fs` reaches only folders the user picked in `dashql:open-directory` (`src/folder_grants.ts`), stored as a JSON list of real paths in `userData/folder-grants.json`. Paths resolve through symbolic links and must stay inside a granted folder; the probes `exists`, `fileStamp` and `listFiles` report other paths as missing, the other operations reject them. A granted folder itself is never removed or renamed. On the first start with grants, `dashql:claim-workbook-folder` grants the workbook folders that the manifest already registers, if they hold `dashql-workbook.json`, `dashql-session.json` or `dashql-notebook.json`. |
| Workbook folder changes | No file watching; the renderer checks workbook folders on window focus and before script writes, see `native_file_sync.md` |
| Open external | `shell.openExternal` for `https:` URLs only |
| OAuth loopback | Node HTTP server in main (`src/oauth_loopback.ts`), used by Trino; Salesforce uses the deep-link relay (`oauth_salesforce.md`) |
| Drag and drop | Renderer DOM drop events, as on the web |
| Updates | `electron-updater` in main (`src/updater.ts`) |
| Pending writes | Before a window closes and before the app quits, main sends `dashql:flush` and waits up to 5 s for `dashql:flushed`; the renderer flushes its storage writer through `onFlush` |
| Agents | `AgentHost` (`src/agent/`) runs a harness of the machine for a question and serves the `dashql` commands of its agent on `127.0.0.1`: `dashql:agent-info`, `-ask`, `-stop`, `-forget`, `-read-conversation`, `-write-conversation`, `-write-file`, `-reply`, and the pushes `dashql:agent-event`, `-call`, `-call-cancel`. A window that reloads or closes stops its turns, quitting stops all of them. See `agent_integration.md` |

## User Data Folder

Electron names the default user data folder after the `name` of the `package.json` (or its `productName`, which the
packaged `package.json` doesn't have), and Chromium keeps the origin private file system of the app there, the whole
storage of `storage_layout.md`. The package was renamed from `@ankoh/dashql-electron` to `@ankoh/dashql-native` and to
`@akohn/dashql-native`, and each rename started the app on an empty storage. The main process therefore pins the folder
before anything uses it: `userData` is `<appData>/DashQL`, e.g. `~/Library/Application Support/DashQL`. A run that
passes `--user-data-dir`, as the tests do, keeps its folder and copies nothing.

If `<appData>/DashQL` doesn't exist yet, the main process first copies the newest earlier folder that exists
(`LEGACY_USER_DATA_FOLDERS` of `src/legacy_user_data.ts`) to it, before anything uses the folder. The copy takes the
whole folder, the origin private file system and `folder-grants.json` with it, and leaves out the lock files of
Chromium. It lands in `DashQL.partial` first and is renamed when complete, an interrupted copy is made again at the next
start. The storage of older folders doesn't merge, the earlier folders stay as they are, a backup that the user may
delete.

## Build and Packaging

- Main and the utility worker compile with `ts_project` (`//packages/dashql-native:compile`); the preload is
  hand-written CommonJS (`src/preload.cjs`). The bridge type the app uses is
  `packages/dashql-app/types/host.d.ts`.
- The renderer is the Vite `native` mode build of the app (`//packages/dashql-app:native`,
  `:native_bundle`), with a relative base and without wasm precompression. The Tauri host loads the same bundle.
- `electron-builder` packages one app per architecture: `//packages/dashql-native:mac_package_arm64` and
  `:mac_package_x86_64` (`scripts/package_macos.sh`, `electron-builder.yml`). Each produces
  `DashQL-<version>-<arch>.{dmg,zip}`, blockmaps and `latest-mac.yml`. The renderer and the addon ship as
  extra resources, the app uses the hardened runtime, and
  `Entitlements.plist` allows JIT, unsigned executable memory, disabled library validation, network client
  access and user-selected file access.
- The addon is built per architecture (`//packages/dashql-native/proxy:addon_aarch64`, `:addon_x86_64`), and so is the
  `dashql` of the agents (`//packages/dashql-cli:dashql_aarch64`, `:dashql_x86_64`), which ships as
  `Contents/Resources/bin/dashql`. An unpackaged app gets it with `--dashql-cli=<path>` from `scripts/run_electron.sh`.
- The fuse `runAsNode` is off (`electronFuses` of `electron-builder.yml`).
- Only macOS is packaged.

The Electron packages use `app_icons_mac.icns` (`//misc/logo-dashql-glyphs:icon_icns_source`): Electron has no
channel dev. The macOS package of Tauri picks the icon by the channel of the version, as the name and the bundle id:
DashQL Dev gets the DEV-badged icon `app_icons_mac_dev.icns` (`:icon_icns_dev`), checked in as the regular one.
Tauri's embedded window icon is the regular PNG of `app_icons_mac.iconset`; the macOS application icon comes from the
packaged `.icns`.

## Signing and Notarization

`package_macos.sh` signs and notarizes through electron-builder when `CSC_LINK` or `CSC_NAME` is set, and
disables identity discovery otherwise. CI (`.github/workflows/build_trusted.yml`) packages both architectures
on macOS runners, signed on pushes to main and on tags. Setup is in `docs/misc/build_signing.md`.

## Updates

`//tools/pack:pack` publishes releases to the R2 bucket behind `https://get.dashql.app`
(`.github/workflows/publish.yml`):

- immutable artifacts at `releases/<version>/macos/<arch>/<artifact>` with
  `Cache-Control: public, max-age=31536000, immutable`, uploaded first,
- mutable manifests at `channels/<channel>/macos/<arch>/latest-mac.yml` with `no-cache`, uploaded last, with
  absolute artifact URLs.

The workflow names the channel with `--channel`: a push to main publishes to latest, a tag to stable, a push to the
pointer dev to dev, and a release moves only its own channel. A tag on an older commit therefore leaves latest at the
tip of main. The channel is part of the version (`bazel/versioning.bzl`, which writes it as `DASHQL_VERSION_CHANNEL` into
`version.env` too), by one rule for every reader: no prerelease is stable, the first prerelease identifier `latest` is
latest, any other prerelease dev. `0.0.20` is stable, `0.0.21-latest.125.ged768a7d4` latest, `0.0.21-dev.125.ged768a7d4`
dev, the same version as on npm. An unknown prerelease is dev: its app has a storage of its own and the apps of stable
and latest never see its channel, so it reaches no user of DashQL. Prereleases
carry the commit, so main, dev and a tag never share a folder `releases/<version>/`, and pack refuses a version of
another channel. The version comes from the update manifests of the artifacts (the Tauri feed for dev), so a tag pushed
after the build does not change what a run publishes.

The channel dev is DashQL Dev, the Tauri host on its own (`packages/dashql-tauri/src/edition.rs`): no Electron app, no
handoff, the feed `channels/dev/macos/latest.json` and the pointer `dev.json`. dev can move to any commit, also back, so
its versions are not ordered by time: publish.yml publishes only the commit that dev points to (`tip_branch`, as main),
and DashQL Dev installs whatever version its feed names, also an older one, on a storage of its own.
The web app offers the downloads of the same channels as the updater (`offeredReleaseChannels` of the app): a build of
dev, dev.dashql.app, offers the dmg of DashQL Dev from `dev.json`, any other build those of stable and latest.

`pack vacuum` keeps the most recently published versions of each channel (`--keep-stable 100 --keep-latest 10
--keep-dev 10`), by the newest `LastModified` of their objects in the listing, and removes the others. It never removes
one that a file below `channels/` points to (`latest-mac.yml`, `handoff-mac.yml`, `latest.json`, the metadata): it
reads them first, and a file it can't read stops it before it deletes anything. The pinned versions come on top of the
ones kept. The prereleases of main from before the channel was part of the version, `0.0.20-dev.125`, count as dev.

The updater (`src/updater.ts`) reads the feed of its channel (`src/update_feed.ts`), downloads only on request, and can
switch between stable and latest. Before each check it asks for `handoff-mac.yml` beside `latest-mac.yml` with a HEAD
request; if the file is there, it reads that manifest instead, whose update is the Tauri app
(`docs/wip/tauri_migration.md`, phase 3). An update installs when the app quits, a handoff update never: only the
Relaunch of the version overlay installs it, after the page copied the storage. While an update downloads or is
downloaded, a check returns its status and configures no other feed, and a second download fails. Integrity relies on
electron-updater's SHA-512 manifest and Apple code signing.

The latest channel enables the [handoff to Tauri](../wip/tauri_migration.md#phase-3-the-handoff-from-electron-with-the-users-data)
through `handoff_electron` in `on_push_main.yml`; stable stays on Electron. Handoff-aware Electron apps read
`handoff-mac.yml`, copy their storage before installing and never install the handoff on quit. A handoff release has no
Electron app, pack refuses one: electron-updater takes only a newer version, so an Electron app of the same version would
be up to date and never hand off. `latest-mac.yml` therefore stays at the last Electron release of the channel, which
older apps first update to and every handoff is newer than. The download metadata of a handoff release offers the
universal Tauri dmg. CI packages Electron for stable and for branches, not for latest and dev.

The latest channel used to be called `canary`, and installed apps from that time have its feed URL compiled in. They
update through it to a build that reads `channels/latest`. URL Rewrite rules of the `dashql.app` zone keep the old URLs
working on `get.dashql.app`. They live only in Cloudflare, no test covers them:

| Path | Rewritten to |
|---|---|
| `/canary.json` | `/latest.json` |
| `/canary-update.json` | `/latest-update.json` |
| `/channels/canary/*` | `/channels/latest/${1}` |

Keep these rules for as long as such installs may exist. There is no telemetry on installed versions, so nothing shows
when they are gone, and without the third rule they stop receiving updates without any visible error.

## Not Implemented

- Universal macOS app and DMG.
- Signed update manifests, staged rollout cohorts, a kill switch, and update failure tests.
- Proxy request cancellation, backpressure, a startup timeout, response size bounds, and restart after a
  utility-process crash.
- Open-file and save-file dialogs, revoking folder grants of removed workbooks, and a renderer-to-main logger.
- Size, cold-start and memory measurements of release artifacts.
- Windows and Linux packages.
