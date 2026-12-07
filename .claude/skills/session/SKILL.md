---
name: session
description: Work in a worktree of your own and land it on main once all tests pass; never pushes. Only when the user runs /session start [name], /session ship or /session end. Not the default, sessions work in the main checkout, where the dev server shows their changes.
disable-model-invocation: true
---

# A session in a worktree of its own

Sessions work in the main checkout by default, where the dev server (`pnpm dev`) shows their changes live. Only a
session that the user starts with `/session start` works in a worktree of its own under `.claude/worktrees/` instead,
so everything in it is the session's own: its subagents work there too. Never start one unasked. `main` moves only by
fast-forward after all tests passed, nobody pushes but the owner. Call `session.sh` of this folder by its absolute
path, `<repository>/.claude/skills/session/session.sh`.

## start [name]

`session.sh start <name>` (a short name of the task, e.g. `outdated-cards`) creates `.claude/worktrees/<name>` on a
branch `session/<name>` from `main` and prints its path. Switch into it with `EnterWorktree` and that `path`. The first
build of a worktree analyzes the repository once, the shared disk cache supplies most of the rest.

## ship

1. Commit in the worktree with plain git, one commit per concern: a fix, its test and its docs belong together, an
   unrelated cleanup is a commit of its own. The subject says in an imperative sentence what the code now does, a
   blank line, then a few lines on why. No attribution lines.
2. Run `session.sh ship` in the worktree, in the background. It rebases the commits onto `main`, runs all tests there
   (Chromium as the one browser, the tests of macOS skip) and fast-forwards `main` with the main checkout if they pass.
   Edits in other files of the main checkout stay as they are. It refuses when `main` moved meanwhile, or when the main
   checkout has edits in a shipped file.
3. A failing test: fix it, commit, ship again. `main` moved: ship again. A conflict with `main` or edits in a shipped
   file: ask the user.
4. Firefox and WebKit (`test_firefox`, `test_webkit`) run in addition, by hand through
   `.claude/skills/kiss-review/bazel-gov.sh`, when the change reaches the browser APIs or the layout of the app.
5. Report the commits, the tests that passed and skipped. Never push.

## end

`ExitWorktree` with `keep`, then `session.sh end <name>` from the main checkout. It removes the worktree, its branch
and its Bazel output base, and refuses while the worktree has uncommitted changes or commits that `main` lacks: ship
them, or ask the user before throwing them away.
