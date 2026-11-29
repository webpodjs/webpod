#!/bin/sh
# Stages what fixtures/pod-boot serves, as symlinks: <out>/engine (QEMU-Wasm dist),
# <out>/fs-worker (packages/fs-worker/dist), <out>/net-worker (packages/net-worker/dist),
# <out>/images/base (webpod-build output).
# Then: WEBPOD_E2E_ROOTS=<out> npx playwright test tests/pod-boot.spec.ts
set -eu
[ $# -eq 3 ] || { echo "usage: $0 <engine-dist> <image-dir> <out>" >&2; exit 2; }
here=$(cd "$(dirname "$0")/../../.." && pwd)
engine=$(cd "$1" && pwd)
image=$(cd "$2" && pwd)
mkdir -p "$3/images"
out=$(cd "$3" && pwd)
ln -sfn "$engine" "$out/engine"
ln -sfn "$here/packages/fs-worker/dist" "$out/fs-worker"
ln -sfn "$here/packages/net-worker/dist" "$out/net-worker"
ln -sfn "$image" "$out/images/base"
echo "staged $out"
