# AGENTS

Guidance for coding agents. Read the docs of an area before changing it. Paths are relative to `docs/` unless they
start with `packages/`.

## Read first

- `agents/build_bazel_targets.md`: always, before building or testing; every build and test is a Bazel target,
  the lints too (ESLint of the TypeScript, Clippy and rustfmt of the Rust). Before calling a change done, run every
  test that depends on the changed files, across packages, not only those of the packages you edited (The Tests of a
  Change).
- `agents/core_first.md`: before writing TypeScript; logic that fits the core is Rust in the core module.
- `agents/writing_components.md`: before writing a React component; components show models, hooks bind the runtime.

## Index

- Build and release: `agents/build_rust_coverage.md` (coverage), `agents/rust_analyzer.md` (rust-project.json),
  `misc/build_bazel_cache.md` (remote cache), `misc/build_signing.md` (macOS signing),
  `misc/ios_signing.md` (the portal steps for TestFlight), `misc/deploy_cloudflare_pages.md` (deploying dashql.app),
  `design/test_data.md` (datasets of data.dashql.app), `packages/dashql/README.md` and
  `packages/dashql-react/README.md` (the packages on npm)
- SQL: `agents/sql_scripts.md` (reentrant scripts), `agents/core_sql_formatting.md` (extending the formatter),
  `design/sql_formatter_coverage.md` (its test gates), `design/sql_grammar.md` (deviations from PostgreSQL)
- Parser and analysis: `design/core_parser.md`, `design/core_quirks.md` (kept on purpose),
  `design/capabilities.md` (the extensions of SQL that a host offers, `capabilities: [...]` of snapshots),
  `design/core_analysis_catalog.md` (catalog types, name resolution), `design/core_completion.md`,
  `design/core_completion_ranking.md`
- Catalog: `design/catalog_updates.md` (following the connection), `design/catalog_batching.md` (SQL to descriptors)
- Planner and runs: `design/planner.md`, `design/planner_dependencies.md`, `design/script_references.md` (`:foo`),
  `design/workbook_graph_execution.md`, `design/workbook_results.md` (stored results of the scripts),
  `wip/result_windows.md` (results out of the JavaScript heap, the grid reads windows),
  `wip/workbook_connections.md` (the connections of a workbook in the feed, console, board and dataflow)
- Core and runtime: `design/dashql_core.md` (the Rust crates, the core module, the host, the rules),
  `design/dashql_runtime.md` (`@akohn/dashql`, views, dispatch, where tests go, perf marks),
  `packages/dashql/test/browser/README.md` (the browser tests of the bindings)
- Shell: `design/extensions.md` (`\extension`, the extensions of the embedded Hyper)
- Workbooks: `design/workbook_inputs.md` (`@param`), `design/vis_comments.md` (`@vis`, `@board`, `@flow`),
  `design/workbook_tables.md` (`.dashql` files, links), `design/workbook_publishing.md` (static hosts),
  `design/storage_layout.md` (OPFS, Node, migrations),
  `design/native_file_sync.md` (native folders)
- Views: `design/narrow_layouts.md` (width classes, one UI from phones to desktops), `design/dataflow.md`,
  `design/trino_plan.md` (query profiles), `design/vegalite_crossfilter.md`, `design/examples.md` (demos),
  `design/ui_icons.md` (the SVG symbol atlas), `design/app_theme.md` (colors)
- Connections: `design/connection_authentication.md` (connections of one server and user share an authentication),
  `design/oauth_salesforce.md`, `misc/setup_data_cloud.md`, `misc/salesforce_v3_http.md`, `design/hyper_links.md`,
  `misc/setup_hyperd.md`
- Agents: `design/agent_integration.md` (start here: the desktop app runs a harness per question, the agent calls the
  page with `dashql`), `design/agent_integration_tests.md`, `packages/dashql-cli/README.md` (the `dashql` commands)
- hyperdb-edge: `wip/hyperdb_edge.md`, `wip/hyperdb_edge_stores.md`
- Monitoring: `wip/monitoring.md` (devices and time of use of the web and Tauri apps, the options on Cloudflare)
- Drives: `wip/google_drive.md` (open and save `.dashql` files in Google Drive, the interface for other drives, the setup at Google)
- Telemetry: `wip/telemetry.md` (anonymous telemetry events in `telemetry/*.arrows` of the OPFS)
- Website: `agents/architecture_diagrams.md` (the style of the architecture diagrams of dashql.org, for new ones)
- Hosts and embeds: `design/electron.md` (desktop app), `design/tauri_origin.md` (the Tauri app on loopback HTTPS
  with a pinned certificate per launch), `wip/tauri_migration.md` (the plan from Electron to Tauri, macOS then iOS),
  `design/app_csp.md`, `design/document_isolation_policy.md`,
  `wip/embeds.md`, `design/slack_app.md` (deploy: `packages/dashql-slack/README.md`), `packages/dashql-mcp/README.md`,
  `design/tools.md` (pages of their own at `tools.html#/<id>`, e.g. unpacker), `reports/tauri_results.md`
  (experiments: Tauri and WKWebView with loopback HTTPS, a pinned certificate, the custom scheme, iOS memory; their
  definition in `reports/tauri_experiments.md`)

## Third-party notices

`NOTICE` lists vendored third-party code and assets with their licenses. Add an entry when you vendor something, and
remove it when that code is deleted.
