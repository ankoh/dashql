#!/usr/bin/env bash
# A worktree of its own for a session: start it from main, ship its commits onto main once all tests pass, end it.
# Never pushes. See SKILL.md of this folder.
#   session.sh start <name>   a worktree .claude/worktrees/<name> on a branch session/<name> from main, prints its path
#   session.sh ship           in the worktree: rebase onto main, run all tests, fast-forward main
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
    "$GOV" test --build_tests_only --test_output=errors --test_tag_filters=-firefox,-webkit \
        -- //... -//packages/dashql-app:coverage_chromium || die "the tests failed, main stays"
    git update-ref refs/heads/main HEAD "$main" || die "main moved, run ship again"
    # The checkouts of main follow for the shipped files: the index takes the commit, a file that still has the old
    # content takes the new one, a file that the commits add is written unless the checkout has one of that name, a
    # file with edits of another session keeps them
    local new files checkout f
    new=$(git rev-parse HEAD)
    mapfile -t files < <(git diff --no-renames --name-only "$main" "$new")
    git worktree list --porcelain | awk '/^worktree /{w=substr($0,10)} /^branch refs\/heads\/main$/{print w}' |
    while IFS= read -r checkout; do
        for f in "${files[@]}"; do
            if [ -e "$checkout/$f" ] && [ "$(git -C "$checkout" hash-object -- "$f")" = "$(git rev-parse -q --verify "$main:$f" || true)" ]; then
                if git cat-file -e "$new:$f" 2>/dev/null; then git cat-file blob "$new:$f" > "$checkout/$f"; else rm -f -- "$checkout/$f"; fi
            elif [ ! -e "$checkout/$f" ] && ! git cat-file -e "$main:$f" 2>/dev/null && git cat-file -e "$new:$f" 2>/dev/null; then
                mkdir -p -- "$(dirname -- "$checkout/$f")"
                git cat-file blob "$new:$f" > "$checkout/$f"
                # An executable keeps its mode
                if [ "$(git ls-tree "$new" -- "$f" | awk '{print $1}')" = 100755 ]; then chmod +x -- "$checkout/$f"; fi
            fi
            if git cat-file -e "$new:$f" 2>/dev/null; then
                git -C "$checkout" update-index --add --cacheinfo "$(git ls-tree "$new" -- "$f" | awk '{print $1}'),$(git rev-parse "$new:$f"),$f"
            else
                git -C "$checkout" update-index --force-remove -- "$f"
            fi
        done
    done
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
