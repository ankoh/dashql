---
name: flake-review
description: Unattended review of the dashql tests for flake potential: read-only reviewers per test area judge how the tests and their helpers are written (timing, React lanes, shared state between files, processes, ports, clocks), then fix agents in waves make them deterministic and land the fixes on main, and the owner gets a report. Use when the user runs /flake-review [scope], e.g. /flake-review, /flake-review packages/dashql-app, /flake-review "since 3 days ago".
---

# Flake review run

The owner wants tests that pass or fail for the same reason every time. This run finds tests whose outcome depends on
timing, load, file order, the machine or chance, and makes them deterministic. It judges the tests by how they are
written, not by CI logs: a race that never fired yet is still a finding. It runs without the owner: fix what is clear,
defer what is the owner's call, never push.

Argument, the scope:
- none (the default): the areas reviewed longest ago or never, about 6, see "Areas";
- paths or area names: just those;
- "since <date or commit>": the tests and helpers those commits touched, read as whole files, plus the code under test.

Note the commit of `main` at the start as `START` and keep it fixed for the run.

Bazel only through `/home/andre/repos/dashql/.claude/skills/kiss-review/bazel-gov.sh <command> [args...]` (slots,
one browser suite at a time, load and memory gates). Plain `bazel build/test` is forbidden. Other sessions edit the
main checkout concurrently: never stash, reset or stage in it.

`checklist.md` in this folder is the yardstick: how the suites run, the mechanisms that flaked here, and their
deterministic fixes. Every reviewer and fix agent reads it. Extend it at the end of a run with any new mechanism.

## What counts

- A finding names the mechanism step by step: the interleaving, the load or the environment that fails the test, and
  why the code under test allows it (is the promise really resolved before the effect? is the update really in the
  default lane? is the port really freed?). Unverified claims are dropped.
- Shared helpers first: one wrong default in `waitFor` or `act` affects hundreds of tests, so it ranks above any single
  test.
- Vacuous tests (a negative check after a sleep that passes without checking anything under load) are findings of a
  lower rank: they hide regressions instead of failing.
- Races in product code that a test exposes (a fire-and-forget write observed by the caller) are bugs: fix the code.
- Not fixes: retries, longer sleeps, `catch {}`, `flaky_test_attempts`. Longer timeouts only for real load-bound work.

## Phase 1: review (read-only, parallel)

### Areas

The test areas, as of 2026-12-01 (test files in parentheses):
- infrastructure: the browser drivers and page tests (`packages/dashql-app/test/*.mjs`), the bindings runner
  (`packages/dashql/test/browser/`), the compat layers and frame (`packages/dashql-app/src/tests/`),
  `packages/dashql-react/src/testing/`, `packages/dashql/test/setup_node.mjs`, vitest configs, the test rules in
  `bazel/`, CI test steps;
- app workbook: `packages/dashql-app/src/workbook/` (~92);
- app other: `packages/dashql-app/src/` outside `workbook/` and `tests/` (~120);
- TS runtime and React: `packages/dashql/src` (~78, Node and browser) and `packages/dashql-react/src` (~80);
- Rust: the `tests/` folders and `#[cfg(test)]` modules of the core crates, runtime, storage, shell, profile, bindings,
  dataflow, parser, CLI, `dashql-tauri` (`src/` builds on macOS only: fixes go out as patches), `tools/pack`,
  `tools/sql_format`, `tests/snapshots`, `tests/trino`, `tests/hyper`;
- Node packages: `packages/dashql-native` (with `agent/` and the Rust `proxy/`), `dashql-mcp`, `dashql-slack`,
  `hyperdb-edge` (with `stores/`).

Adjust the list when tests moved and write it back here. `reviewed.md` in this folder (ignored by git) keeps one line
per area and run: `<date> <START short hash> <area>`. Without an argument take the areas it never lists, then those
reviewed longest ago; bring one forward when its tests changed a lot since
(`git diff --shortstat <its commit> START -- <paths>`). Append the lines at the end of the run.

### Reviewers

Spawn one `general-purpose` reviewer per area, all in one message, in the background. Each prompt holds:
- the paths of the area, the docs to read first (from `AGENTS.md`), and `checklist.md`;
- how its tests run (which runner, which helpers), to be confirmed from the BUILD files and configs;
- what to focus on in that area (the checklist sections that apply);
- the rule: no edits, no Bazel, no git stash/reset/checkout; git, grep and cat are fine;
- the output: up to 15 findings ranked by likelihood under load × number of tests affected, each with `file:line` at
  START and the test name, the mechanism, the deterministic fix (and whether a shared helper should change instead),
  likelihood and confidence (verified / plausible); then the recurring patterns with counts and the good patterns
  worth making the rule; then a 2–3 sentence verdict.

When the reports come in, check one or two claims of each yourself. Write each area's findings to the scratchpad
(`findings_<area>.md`). Move the findings about a shared helper, from whichever area, into the infrastructure file:
the helper is fixed once, and the per-test fixes build on it.

## Phase 2: fix (waves of 2, each in its own worktree)

At most 2 fix agents at a time (each worktree costs a Bazel output base, ~3 GB and ~10 min the first time). Order:
1. the shared helpers (infrastructure) with the areas whose files don't touch them (Rust, Node packages);
2. the app (workbook and other in one agent, they share the runner) with the TS runtime and React;
3. anything left, and the docs.

Start the next agent as soon as one is landed, if its files don't overlap with the one still running. The per-test
agents get a list of what the shared helpers now do (from the landed commits), so they mark findings the helpers
already cover instead of changing tests.

Write a common brief to the scratchpad and give each agent the brief, its findings file and `checklist.md`. Spawn with
`isolation: "worktree"`, `subagent_type: "general-purpose"`, in the background. The brief says:
- Detached HEAD of current main (`git checkout --detach refs/heads/main`); re-locate code by name.
- Verify each finding first; skip it with the reason if the mechanism isn't real. Re-check findings against helper
  changes that landed earlier in the run: some become moot.
- Fix in the shared helper when a pattern repeats. Fix product code when the race is in the product.
- A helper change that makes many tests fail (say "fail a file that leaves DOM behind"): measure first, report the count
  instead of rewriting dozens of tests.
- Don't change user-visible behavior, a public API or a file format, and don't rewrite hundreds of lines of tests:
  list those as decisions for the owner with a sketch. macOS-only code goes into a `<area>_mac.patch`.
- Tests before landing, all through the wrapper: the touched packages' tests, ESLint, Clippy, rustfmt; for a timing
  fix also `--runs_per_test=3` of the touched target once; for the app the typecheck
  (`build --config=fastbuild --output_groups=typecheck //packages/dashql-app:tsc`) and `test_chromium`, and
  `test_firefox` once when error handling or rejections changed. A timeout under load is not a failure: rerun. No dev
  servers, no own Chrome, never `tests/agents`.
- One commit per concern: subject an imperative sentence of what the code now does, blank line, a body of the why
  wrapped at 120 columns, no attribution lines. Comments describe the current behavior and why, no history.
- Don't land: a guard refuses git commands on the main checkout from a worktree (it did for every fix agent on
  2026-12-01). Leave the tested commits on a branch `flake-<area>-fixes` based on current main; before reporting, rebase
  it onto `refs/heads/main` if main moved, and re-test.
- End with: the branch and the main it is based on, each finding fixed / skipped / deferred with the reason, commits,
  tests with exit codes, Mac patches, and any new mechanism or rule for `checklist.md`.

## Landing (the orchestrator)

Read the branch's diff, the product code first. Then `land.sh <main the branch is based on> flake-<area>-fixes` of this
folder: it fast-forwards main with a compare-and-swap and brings the main checkout's files and index along, and refuses
when main moved or the main checkout has edits in those files. When main moved, cherry-pick the branch onto main in a
worktree, run the touched tests again, and land that. Never stash or reset the main checkout.

## Cleanup after each fix agent

- Remove its worktree and branches (`git worktree remove <path>`, `git worktree unlock` first if the agent's lock is
  still on it, `git branch -D worktree-agent-<id> flake-<area>-fixes`).
- Remove its Bazel output base,
  `~/.cache/bazel/_bazel_$USER/$(echo -n <absolute worktree path> | md5sum | cut -d' ' -f1)` (`chmod -R u+w` first).
- At the end, check that the main checkout is on `main` (`git symbolic-ref HEAD`) and `git status` is clean apart from
  other sessions' edits.

## Report

Write it to the scratchpad as `flake-review-<date>.md` and say the same in the final message:
- a table per area: findings fixed, skipped, deferred, commits;
- the shared helpers that changed and what every test now gets from them;
- product bugs fixed;
- decisions for the owner with sketches, Mac patches to apply;
- new entries of `checklist.md`;
- what to watch: suites that didn't run locally (Firefox, WebKit, macOS, CI partitions).

Nothing is pushed: the owner reviews `git log origin/main..main` and pushes.
