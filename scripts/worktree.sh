#!/usr/bin/env bash
# A separate checkout for parallel or long work, so it never shares a branch or a working tree
# with another session in the main checkout. node_modules and objs/ are symlinked from the main
# checkout, so tests, the build and scripts/test-stack.sh work in it straight away.
# Usage: scripts/worktree.sh add <name> [base]   # branch <name> (made from [base], default HEAD
#                                                  # of the main checkout) at $WT_DIR/<name>
#            [--goryu <tag>]                       # private objs/ with that Goryu release
#                                                  # (e.g. v3.10.0), the rest linked
#        scripts/worktree.sh remove <name>       # removes the checkout; the branch is kept
#        scripts/worktree.sh list
# WT_DIR defaults to a bunryu-worktrees folder beside the main checkout.
set -euo pipefail
MAIN=$(cd "$(git rev-parse --path-format=absolute --git-common-dir)/.." && pwd)
WT_DIR=${WT_DIR:-$(dirname "$MAIN")/bunryu-worktrees}

usage() {
  echo "usage: $0 add <name> [base] [--goryu <tag>] | remove <name> | list"
  exit 2
}

# Downloads a Goryu release into $1 and extracts it into $1/release once its checksum passes.
fetch_goryu() {
  local tmp=$1 tag=$2 asset=goryu-linux-x86_64.tar.gz file
  local url="https://github.com/live-miracles/goryu/releases/download/$tag"
  for file in "$asset" checksums.sha256; do
    curl -fsSL "$url/$file" -o "$tmp/$file" || {
      echo "ERROR: could not download $url/$file" >&2
      exit 1
    }
  done
  # An asset missing from the list leaves sha256sum no line to check, which it fails.
  (cd "$tmp" && awk -v f="$asset" '$2 == f' checksums.sha256 | sha256sum --check --quiet -) || {
    echo "ERROR: checksum mismatch for $asset of Goryu $tag" >&2
    exit 1
  }
  mkdir "$tmp/release"
  tar -xzf "$tmp/$asset" -C "$tmp/release"
}

case "${1:-}" in
  add)
    name=${2:?worktree name}
    dir="$WT_DIR/$name"
    shift 2
    base=HEAD goryu=
    if [[ $# -gt 0 && $1 != --* ]]; then
      base=$1
      shift
    fi
    if [[ $# -gt 0 ]]; then
      [[ $# -eq 2 && $1 == --goryu && -n $2 ]] || usage
      goryu=$2
      # Fetched and verified first, so a failure leaves no worktree or branch behind.
      tmp=$(mktemp -d)
      trap 'rm -rf "$tmp"' EXIT
      fetch_goryu "$tmp" "$goryu"
    fi
    mkdir -p "$WT_DIR"
    if git -C "$MAIN" show-ref --verify --quiet "refs/heads/$name"; then
      git -C "$MAIN" worktree add -q "$dir" "$name"
    else
      git -C "$MAIN" worktree add -q -b "$name" "$dir" "$base"
    fi
    ln -s "$MAIN/node_modules" "$dir/node_modules"
    if [[ -z $goryu ]]; then
      ln -s "$MAIN/objs" "$dir/objs"
    else
      mkdir "$dir/objs"
      for f in srs ffmpeg ffprobe; do ln -s "$MAIN/objs/$f" "$dir/objs/$f"; done
      # Copied, not linked: dev-server-install.sh rewrites these in place.
      for f in .srs-version .ffmpeg-version; do
        [[ ! -f "$MAIN/objs/$f" ]] || cp "$MAIN/objs/$f" "$dir/objs/$f"
      done
      mv "$tmp/release/bin/goryu" "$tmp/release/lib" "$dir/objs/"
      echo "Goryu $goryu in $dir/objs (npm run goryu finds its libraries; by hand:"
      echo "  LD_LIBRARY_PATH=$dir/objs/lib $dir/objs/goryu --version)"
    fi
    echo "$dir ($(git -C "$dir" log --oneline -1))"
    ;;
  remove)
    name=${2:?worktree name}
    # The symlinks and a private objs/ are gitignored, so a checkout with only them left counts
    # as clean and they go with it (links, not their targets); any uncommitted work makes git
    # refuse, and that is kept rather than forced away.
    git -C "$MAIN" worktree remove "$WT_DIR/$name"
    git -C "$MAIN" worktree prune
    echo "removed $WT_DIR/$name (branch $name kept)"
    ;;
  list) git -C "$MAIN" worktree list ;;
  *) usage ;;
esac
