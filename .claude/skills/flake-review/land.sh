#!/usr/bin/env bash
# Fast-forward main to the tested branch of a fix agent, the main checkout follows with its files and its index. Git
# keeps its other edits. Refuses, changing nothing, when main moved, when the branch does not descend from main, or when
# the main checkout has edits in the files of the branch.
# Usage: land.sh <main as the branch saw it> <branch>
set -euo pipefail
cd "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"
OLD=$1; NEW=$2
[ "$(git symbolic-ref -q HEAD)" = refs/heads/main ] || { echo "main checkout not on main"; exit 1; }
[ "$(git rev-parse refs/heads/main)" = "$(git rev-parse "$OLD")" ] || { echo "main moved"; exit 1; }
git merge --ff-only -q "$NEW"
echo "main: $(git log --oneline -1 main)"; git status --short
