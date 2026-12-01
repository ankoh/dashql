# Flake checklist of dashql

What makes a dashql test pass or fail on the same code. Reviewers judge the tests by how they are written, not by CI
logs. Each entry names the mechanism, how to spot it, and the deterministic fix. A finding needs a concrete interleaving
or environment that fails it; "uses setTimeout" alone is not a finding.

## How the tests run

- Bazel runs every suite with one local test job, but beside other agents' builds: load up to 16 on 16 cores. A test
  that takes 3 s idle took over 20 s. Budgets must hold at about 7× the idle time.
- Bazel `size` sets the timeout of the whole target: small 60 s, medium 300 s, large 900 s. A target near a fifth of
  its budget when idle times out under load.
- The app (`//packages/dashql-app:test_chromium|firefox|webkit`) and the bindings (`//packages/dashql/test/browser:*`)
  run their tests in real browsers with Mocha and a compat layer (`src/tests/vitest_compat.ts`,
  `test/browser/vitest_compat.ts`) that provides `vi`, `expect`, `waitFor` and fake timers. `vi.mock` does not exist
  there: dependencies are injected.
- The app's browser driver splits the files into four fixed shards; `DASHQL_BROWSER_TEST_SHARDS` sets how many pages
  load them, CI partitions (`DASHQL_BROWSER_TEST_PARTITION=i/n`) take every n-th shard. All files of a shard run one
  after another in one frame: they share module singletons, the DOM, the OPFS folder of the frame, the core module and
  one HyperDB worker. A leak shows only in the files that follow it in its shard.
- `packages/dashql` runs its `src/runtime` and `src/platform` tests in Node vitest (`VITEST_MAX_WORKERS`), with a shared
  embedded Hyper engine per file (`test/setup_node.mjs`).
- Rust tests run their `#[test]`s in parallel threads of one binary: env vars, cwd, statics and forks are shared.
- Firefox reports late-handled promise rejections as page errors, Chromium does not.

## React and the DOM

- **`act`** (`packages/dashql-react/src/testing/react_act.ts`) is `flushSync`, sync or async, because production React
  has no `act` and the tests use public React APIs only. It renders the sync lane: the updates of its callback before
  any await, discrete events (click, input, keydown) it dispatches, and the passive effects of that commit. Everything
  else renders in a later task of React's Scheduler: an update after an await, the update of an effect, a transition, a
  deferred value, a continuous event (pointermove, pointerover), Suspense, work outside React (a promise of a fake, a
  timer, a worker, Hyper, OPFS). Check those with `await waitForRender(() => expect(...))` on a state that the old
  render can't satisfy. A check right after an `act` with no macrotask in between sees the sync lane every time; an
  await on a worker, a timer or I/O between the trigger and the check lets the Scheduler run or not, by load.
- **`act` called from app code or fakes** (a fake `login` that calls `act` in a click handler) overlaps the test's own
  act. Keep `act` in the test body.
- **Passive effects** that attach an observer (`IntersectionObserver`, `ResizeObserver`), count mounts or set state
  after a non-sync render run in a Scheduler task, not within `act`, a frame or a sleep. Record what a check needs in
  a `useLayoutEffect`, or wait with `waitForRender`.
- **A wait that can pass on the old value**: waiting for "button enabled" when the button was enabled before the
  change, `isRefreshing === false` before the refresh started. Fix: wait for something only the new state has (the new
  URL differs from the previous one), or derive "is the result current" during render from the inputs it was made of
  (`workbook_file_save_overlay.tsx` keeps the settings with the packed file). Never clear a stale result with a
  `setState` in an effect: that update renders after the sync commit, and a fast click (or a test) takes the old one.
- **Fixed sleeps or frames for rendering** (`setTimeout(r, 50)`, two `requestAnimationFrame`s) stand in for a Scheduler
  task or an observer callback. Under load the frame runs before the task. Fix: `waitForRender`.
- **Layout measured before fonts load.** The top frame awaits its fonts (`frame.ts`), but a new iframe or document loads
  `@font-face` fonts on first use and lays out with fallback metrics meanwhile. Fix: await
  `Promise.all(Array.from(doc.fonts, f => f.load()))` before measuring.
- **A database or engine per render in a test** where the product keeps one: product caches keyed by the instance see
  each new proxy as a new database. Create it once in `beforeAll` and pass the same `withoutTermination` view to every
  render.
- **Animations and transitions with short durations**: a stalled thread lets the animation finish before the check.
  Fix: a long duration, check, then `animation.finish()` and await the end.
- **Negative checks after a sleep** ("nothing happened after 50 ms") never fail falsely but check nothing under load.
  Wait for a positive signal that the triggering work settled, then assert the negative: await the shared loader
  promise, wait for a rendered state that only the settled work shows, unmount the component (or call the API that
  flushes pending work) to prove a debounced write doesn't happen, await the same rejected promise with your own
  `catch` to prove the component handled it.

## Waiting

- **`waitFor` budgets.** `vi.waitFor` waits 10 s by default in the app compat, the bindings compat and Node
  (`packages/dashql/test/setup_wait_for.mjs`). It charges each wait at most its delay plus 50 ms, so a stalled main
  thread doesn't use up the budget, and checks once more after the timeout. Work in a worker (Hyper, OPFS) or a real
  timer is charged in full. Don't pass a `{ timeout }` below the default; pass a longer one only for work that truly
  takes longer. Under fake timers `waitFor` advances the clock by its interval.
- **Polls without a deadline** hang until Bazel kills the target with no message; polls with a short deadline and a
  bare assert fail with no context. Fix: await the real signal (a promise resolved in the listener, a `watch` channel)
  under the test timeout; if a poll is unavoidable, give it a generous deadline and a message.
- **Real timers in the code under test** (debounces, poll intervals, `BACKGROUND_ANALYSIS_DELAY_MS`): inject the clock
  or interval. The runtime has `TestClock` (`src/core/testing/test_clock.ts`): its sleeps end only on `clock.elapse()`,
  so a missing one fails every run. A pause can wake another (an edit's analysis pause, then the lookup of stored
  results, which pauses again while the workbook is busy): end the pauses inside the wait,
  `vi.waitFor(async () => { await clock.elapse(); check(); })`, not once before it. `vi.useFakeTimers()` leaves
  `queueMicrotask` real and starts at the current time; pass `toFake` to fake less. Faking rAF stalls the stores that
  flush on frames (`FRAME_UPDATE_SCHEDULER`).
- **Work proportional to a registry in one test** (every snippet, every snapshot): one `it` per case, so each has its
  own budget and a failure names its case. The cases are listed synchronously at registration (before `beforeAll`
  runs), plus one test that the list matches the parsed registry.
- **Engine and process startup inside a test's budget.** hyperdb-wasm compiles in seconds, more under load. Start
  shared engines in a `beforeAll` with a long hook timeout; count process spawns when choosing a timeout.

## Shared state

- The app runner resets at the end of a file: fake timers, spies, stubbed globals, own properties on `navigator`,
  local and session storage; a file that leaves elements in `document.body` fails (only the shared portal root and
  Vega's tooltip are tolerated). An uncaught error or unhandled rejection fails the running file, even after its test
  passed; a file whose registered tests didn't all run fails; `.only` fails the run. Files run in four fixed shards;
  reproduce with `tests.html?autorun&shard=i/4`.
- Not reset, and shared by the files of a shard: listeners and BroadcastChannels, HyperDB databases on the shared
  engine, module singletons (`DETACHED_SELECTION`), Rust statics in the shared core module (entry ids, revisions,
  thread-local counters; see `packages/dashql/test/browser/README.md`). Dispose in `afterEach`, not at the end of the
  test body (a failed assertion skips it); unique names per test; compare ids with each other, never with fixed numbers.
- Within a file nothing is reset between tests: clean up yourself.
- Tests that depend on an earlier test of the file (a table created by test 1): break under a filter or a failure.
  Create shared fixtures in `beforeAll`.
- Rust: `std::env::set_var` races every other thread of the binary, also C code such as libgit2's `getenv` (undefined
  behavior in glibc). Pass values explicitly (a lookup function, explicit params) instead of setting env vars.

## Order and chance

- Order of `Promise.all` completions, worker or channel messages, `HashMap` iteration, `read_dir`, sorts with ties:
  sort before comparing, give every order a total key. (The core hashes with its own FxHash; outputs go through
  `BTreeMap` or sorted lists.)
- **Millisecond clocks.** hyperdb-wasm's `now()` is `Date.now()`. Two rows stamped in the same millisecond tie, and a
  random UUID tie-breaker then decides. Fix: explicit timestamps, or wait for `Date.now()` to pass the current
  millisecond before the row that must sort later (`nextMillisecond()` in the cloud store tests).
- JS-clock rows against the engine's `now()` window (`ts >= now() - interval '60 seconds'`): the gap between
  `beforeAll` and the test eats the margin. Stamp the rows in `beforeEach`, right before the query.
- Functions that read the clock take an optional `now` (`formatRelativeTime(date, now)`); tests pass a fixed one.
- Checks of "what I created" compare against the state before the test's own statements, not an absolute list, and
  reset shared recorders at the start of the test.
- A module instantiated once per bundle keeps the options of the first create in the shard: a later test can't prove
  its default path on the page. Prove it in a fresh realm (a worker).
- Locale and time zone: format with a fixed locale (`en-US`, `en-GB`) and `timeZone: 'UTC'`.
- Unknown keys chosen as small numbers (`999`) collide with a global counter that carries over from earlier files: use
  0 or the type's maximum.

## Processes, files and ports

- **Bind port 0, drop the listener, connect later** (to test "unreachable"): another test can take the port. Use
  `127.0.0.1:1`, or keep the socket bound. Servers listen on port 0 and keep the listener; read the port from it.
- **Killed processes stay zombies** until reaped; `kill(pid, 0)` and `kill -0` succeed on a zombie. An orphaned
  grandchild is reaped by init or the sandbox's pid 1 whenever it gets to it. Poll with a deadline and treat state `Z`
  in `/proc/<pid>/stat` as gone.
- **ETXTBSY**: writing an executable script and exec'ing it while another thread forks lets the child inherit the
  write fd; `execve` then fails. Write the file from a child process (`/bin/sh -c 'cat > "$0" && chmod 755 "$0"'`,
  as `script()` in `packages/dashql-tauri/tests/agent_host_test.rs`) or run it as `/bin/sh <file>`.
- **A file another process writes is there before its content**: wait for the full content (a trailing newline), not
  for the file to exist. An empty pid file read as `Number('')` is pid 0, and `kill(0, 0)` signals the test's own group.
- **"It is gone" checks that pass vacuously**: assert the process runs (the file exists, the listener answers) before
  the stop, then that it's gone after.
- **PIDs counted as gone** can be reused; use a PID above `pid_max`.
- **Child-process helpers without a deadline**: a timed-out child keeps its memory (hyperdb-edge: ~0.85 GB per engine)
  and loads the next tests. Helpers take a deadline, SIGKILL at it and fail naming the command (`edge()` in
  `packages/hyperdb-edge/src/cli/cli.test.ts`). A test's timeout is above the sum of the deadlines of the processes it
  starts. Suites that start real processes set vitest's `testTimeout` above the 5 s default and a Bazel size to match.
  Suites that start the engine run alone, never two at once.
- **The child's `exit` before its last IPC messages**: Node fires `close` after the IPC channel disconnected, `exit`
  may come before the last messages. Settle pending calls on `close`.
- **Proving a cancel with an elapsed-time bound**: cancel work that can't finish within the test (a query of hours);
  that the call returns is then the proof.
- **Windows counted from a start** (batch flush after 100 ms, read timeout 200 ms) include a descheduled thread. When
  a test only needs "a flush happens", give the window seconds.
- **Fire-and-forget writes a caller observes** (`void this.#write(...)` before emitting "done"): a race in the product,
  not only the test. Await the write before signalling completion.
- Temp dirs: `mkdtemp` under `TEST_TMPDIR` per test (Rust: `TEST_TMPDIR` + pid + counter). Never fixed names in `/tmp`
  or the cwd. Never the real `$HOME`: pass `{PATH, HOME: dir}` to child processes.
- PATH searches in tests see the machine's `/usr/bin`: search only the test's own folders.

## Not fixes

Retries, longer sleeps, `catch {}` around a step, `toBeOneOf([...])` and `flaky_test_attempts` hide the race. Raise a
timeout only where the work is real and load-bound (engine start, process spawns, the Bazel size of a slow target).

## Known and left on purpose (2026-12-01)

Don't report these again unless their code changed:
- negative checks after sleeps without a cheap positive signal: `workbook_shell_page.test.tsx` (empty Enter, rename,
  focus tests), `workbook_url_share_overlay.test.tsx` (unknown workbook), `workbook_workbench_sidebar_creation.test.tsx`
  (settings stay open), `native_workbook_sync.test.tsx` (stops checking on unmount), `host/app_ownership.test.ts`,
  `app/hyper_links_follow.test.tsx`, `results/cell_detail_overlay_view.test.tsx` (format kept),
  `app/loading/shared_workbook_import.test.tsx` (signal not aborted);
- `DETACHED_SELECTION` (`scripts/script_selection.ts`) and `sizeObservers` (`feed/workbook_feed.test.tsx`) shared
  between files, latent;
- `hyperdb-edge/stores/claude_agent_sdk_usage.test.ts`: its tests build on each other on purpose;
- `tests/trino`: manual target with sampled QueryInfo and a picked port;
- the duplicated single-thread fake executor and clock of 7 Rust runtime test files (deterministic, a candidate for one
  test-support module, not a flake).
