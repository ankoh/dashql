#!/usr/bin/env bash
# Fast-forward main to the tested branch of a fix agent and bring the main checkout along for the files of the branch.
# Refuses when main moved, when the branch does not descend from main, or when the main checkout has edits in them.
# Usage: land.sh <main as the branch saw it> <branch>
set -euo pipefail
cd /home/andre/repos/dashql
OLD=$1; NEW=$2
[ "$(git rev-parse refs/heads/main)" = "$(git rev-parse $OLD)" ] || { echo "main moved"; exit 1; }
git merge-base --is-ancestor $OLD $NEW || { echo "not a descendant"; exit 1; }
[ "$(git symbolic-ref HEAD)" = refs/heads/main ] || { echo "main checkout not on main"; exit 1; }
FILES=$(git diff --no-renames --name-only $OLD $NEW)
for f in $FILES; do
  old_blob=$(git rev-parse -q --verify "$OLD:$f" || echo none)
  idx=$(git ls-files -s -- "$f" | awk '{print $2}'); idx=${idx:-none}
  if [ -e "$f" ]; then wt=$(git hash-object -- "$f"); else wt=none; fi
  [ "$idx" = "$old_blob" ] && [ "$wt" = "$old_blob" ] || { echo "local edits in $f"; exit 1; }
done
git update-ref refs/heads/main $NEW $(git rev-parse $OLD)
for f in $FILES; do
  if new_blob=$(git rev-parse -q --verify "$NEW:$f"); then
    mode=$(git ls-tree $NEW -- "$f" | awk '{print $1}')
    mkdir -p "$(dirname "$f")"; git cat-file blob $new_blob > "$f"; chmod $([ "$mode" = 100755 ] && echo 755 || echo 644) "$f"
    git update-index --add --cacheinfo $mode,$new_blob,"$f"
  else
    rm -f -- "$f"; git update-index --force-remove -- "$f"
  fi
done
echo "main: $(git log --oneline -1 main)"; git status --short
