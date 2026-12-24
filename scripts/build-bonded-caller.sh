#!/usr/bin/env bash
# Builds objs/bonded-caller, the test encoder that publishes a bonded SRT input (FFmpeg cannot
# open an SRT socket group). scripts/test-faults.mjs calls this and skips its bonded checks, with
# the message printed here, when it fails.
# The source is Goryu's own test tool, tests/e2e/bonded_caller.c: from the checkout beside the
# main one, else from GitHub at the version scripts/server-install.sh pins. gcc and the libsrt
# headers come from the goryu-dev image that `npm run dev-install` leaves behind, so nothing has to
# be installed. Delete objs/bonded-caller to build it again.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
OUT="$REPO/objs/bonded-caller"
[ ! -x "$OUT" ] || exit 0

fail() {
  echo "$1" >&2
  exit 1
}
command -v docker > /dev/null || fail "docker is needed to build the bonded caller"
IMAGE=$(docker image ls --format '{{.Repository}}:{{.Tag}}' goryu-dev 2> /dev/null | head -n 1) || true
[ -n "$IMAGE" ] || fail "no goryu-dev image with gcc and libsrt: run npm run goryu:build"

STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
MAIN=$(cd "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)/.." && pwd)
# shellcheck disable=SC2016 # a literal ${...} in the installer
VERSION=$(sed -n 's/^SRT_RELEASE_TAG="${SRT_RELEASE_TAG:-\(.*\)}"$/\1/p' "$REPO/scripts/server-install.sh")
for file in bonded_caller.c numbered_ts.h; do
  cp "$MAIN/../goryu/tests/e2e/$file" "$STAGE/" 2> /dev/null \
    || curl -fsSL -o "$STAGE/$file" "https://raw.githubusercontent.com/live-miracles/goryu/$VERSION/tests/e2e/$file" \
    || fail "no source: neither ../goryu nor GitHub ($VERSION) has tests/e2e/$file"
done
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$STAGE:/w" -w /w "$IMAGE" \
  sh -c 'gcc -O2 -o bonded-caller bonded_caller.c $(pkg-config --cflags --libs srt) -lpthread' >&2 \
  || fail "the bonded caller did not compile"
install -m 755 "$STAGE/bonded-caller" "$OUT"
