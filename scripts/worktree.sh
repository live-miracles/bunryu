#!/usr/bin/env bash
# A separate checkout for parallel or long work, so it never shares a branch or a working tree
# with another session in the main checkout. node_modules and objs/ are symlinked from the main
# checkout, so tests, the build and scripts/test-stack.sh work in it straight away.
# Usage: scripts/worktree.sh add <name> [base]   # branch <name> (made from [base], default HEAD
#                                                  # of the main checkout) at $WT_DIR/<name>
#        scripts/worktree.sh remove <name>       # removes the checkout; the branch is kept
#        scripts/worktree.sh list
# WT_DIR defaults to a bunryu-worktrees folder beside the main checkout.
set -euo pipefail
MAIN=$(cd "$(git rev-parse --path-format=absolute --git-common-dir)/.." && pwd)
WT_DIR=${WT_DIR:-$(dirname "$MAIN")/bunryu-worktrees}

case "${1:-}" in
  add)
    name=${2:?worktree name}
    dir="$WT_DIR/$name"
    mkdir -p "$WT_DIR"
    if git -C "$MAIN" show-ref --verify --quiet "refs/heads/$name"; then
      git -C "$MAIN" worktree add -q "$dir" "$name"
    else
      git -C "$MAIN" worktree add -q -b "$name" "$dir" "${3:-HEAD}"
    fi
    ln -s "$MAIN/node_modules" "$dir/node_modules"
    ln -s "$MAIN/objs" "$dir/objs"
    echo "$dir ($(git -C "$dir" log --oneline -1))"
    ;;
  remove)
    name=${2:?worktree name}
    # The symlinks are gitignored, so a checkout with only them left counts as clean; any
    # uncommitted work makes git refuse, and that is kept rather than forced away.
    git -C "$MAIN" worktree remove "$WT_DIR/$name"
    git -C "$MAIN" worktree prune
    echo "removed $WT_DIR/$name (branch $name kept)"
    ;;
  list) git -C "$MAIN" worktree list ;;
  *)
    echo "usage: $0 add <name> [base] | remove <name> | list"
    exit 2
    ;;
esac
