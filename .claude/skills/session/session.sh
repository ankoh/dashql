#!/usr/bin/env bash
# A worktree of its own for a session: start it from main, ship its commits onto main once all tests pass, end it.
# Never pushes. See SKILL.md of this folder.
#   session.sh start <name>   a worktree .claude/worktrees/<name> on a branch session/<name> from main, prints its path
#   session.sh ship           in the worktree: rebase onto main, run all tests, fast-forward main with its checkout
#   session.sh end <name>     remove the worktree, its branch and its Bazel output base; refuses unshipped work
set -euo pipefail
die() { echo "session: $*" >&2; exit 1; }
REPO=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
GOV=$REPO/.claude/skills/kiss-review/bazel-gov.sh

output_base() { echo "$HOME/.cache/bazel/_bazel_$USER/$(echo -n "$1" | md5sum | cut -d' ' -f1)"; }

start() {
    local name=$1 path=$REPO/.claude/worktrees/$1
    [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || die "a name of letters, digits, dots, dashes and underscores"
    git -C "$REPO" worktree add -q -b "session/$name" "$path" refs/heads/main
    echo "$path"
}

ship() {
    local branch main
    branch=$(git symbolic-ref --short HEAD)
    [[ "$branch" == session/* ]] || die "not in the worktree of a session"
    [ -z "$(git status --porcelain)" ] || die "commit or remove the uncommitted changes first"
    main=$(git rev-parse refs/heads/main)
    git rebase -q "$main" || { git rebase --abort; die "the commits conflict with main, merge it by hand"; }
    [ "$(git rev-parse HEAD)" != "$main" ] || die "no commits to ship"
    git log --oneline "$main..HEAD"
    # All tests with Chromium as the one browser, the tests of other platforms skip
    "$GOV" test --config=precommit --build_tests_only --test_output=errors \
        -- //... || die "the tests failed, main stays"
    [ "$(git -C "$REPO" symbolic-ref -q HEAD)" = refs/heads/main ] || die "the main checkout is not on main, main stays"
    [ "$(git rev-parse refs/heads/main)" = "$main" ] || die "main moved, run ship again"
    # The main checkout follows with its files and its index. Git keeps its other edits, and refuses before it changes
    # anything when they are in a shipped file.
    git -C "$REPO" merge --ff-only -q "$(git rev-parse HEAD)" || die "git refused the fast-forward, main stays"
    echo "main: $(git log --oneline -1 refs/heads/main)"
}

end() {
    local name=$1 path=$REPO/.claude/worktrees/$1 base
    [ -d "$path" ] || die "no worktree $path"
    [ -z "$(git -C "$path" status --porcelain)" ] || die "$path has uncommitted changes"
    git -C "$REPO" merge-base --is-ancestor "session/$name" refs/heads/main || die "session/$name has commits that main lacks"
    base=$(output_base "$path")
    (cd "$path" && bazel --output_base="$base" shutdown) >/dev/null 2>&1 || true
    chmod -R u+w "$base" 2>/dev/null || true
    rm -rf "$base"
    git -C "$REPO" worktree remove "$path"
    git -C "$REPO" branch -q -D "session/$name"
    echo "removed $path"
}

case "${1:-}" in
    start) [ $# -eq 2 ] || die "usage: start <name>"; start "$2" ;;
    ship) [ $# -eq 1 ] || die "usage: ship"; ship ;;
    end) [ $# -eq 2 ] || die "usage: end <name>"; end "$2" ;;
    *) die "usage: session.sh start <name> | ship | end <name>" ;;
esac
