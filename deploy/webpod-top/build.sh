#!/bin/sh
# Builds the webpod.top demo (examples/mini-ide) into deploy/webpod-top/dist:
#   public/   Workers static assets: the page, Vite's assets, the engine, the FS and net Workers,
#             and _headers (their isolation and cache headers: they are answered without the Worker)
#   r2/       R2 objects, keyed by their URL path: the node image with its boot snapshot (read with
#             Range requests) and any other file over 25 MiB (the static assets limit)
# The webpod assets are served under webpod/v<version>/, so they can be cached for a year.
# Usage: deploy/webpod-top/build.sh <engine dist> <node image dir> [version]
# Needs the repository built first: npm install && npm run build, packages/fs-worker/build.sh,
# packages/net-worker/build.sh (docs/quickstart.md). The node image should have a boot snapshot
# for this engine (boot/boot.json: a release's image, or ENGINE=<engine> images/build.sh node).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
engine=$(cd "${1:?usage: build.sh <engine dist> <node image dir> [version]}" && pwd)
image=$(cd "${2:?usage: build.sh <engine dist> <node image dir> [version]}" && pwd)
version=${3:-0.1.0}
[ -f "$engine/engine-manifest.json" ] || { echo "no engine-manifest.json in $engine" >&2; exit 1; }
[ -f "$image/root.erofs.wpim" ] || { echo "no root.erofs.wpim in $image" >&2; exit 1; }
[ -f "$image/boot/boot.json" ] || echo "warning: $image has no boot snapshot: every first visit boots Linux" >&2
[ -f "$repo/packages/fs-worker/dist/worker.js" ] || { echo "build the FS Worker first (packages/fs-worker/build.sh)" >&2; exit 1; }

out=$here/dist
rm -rf "$out"
mkdir -p "$out/r2"
images=$(mktemp -d)
trap 'rm -rf "$images"' EXIT
ln -s "$image" "$images/node"
(cd "$repo/examples/mini-ide" &&
  WEBPOD_ENGINE=$engine WEBPOD_IMAGES=$images WEBPOD_COPY_IMAGES=1 WEBPOD_PATH="webpod/v$version" \
    npx vite build --outDir "$out/public" --emptyOutDir)

cd "$out/public"
{ echo "webpod/v$version/images"; find . -type f -size +25M | sed 's|^\./||'; } | while read -r p; do
  [ -e "$p" ] || continue
  mkdir -p "$out/r2/$(dirname "$p")"
  mv "$p" "$out/r2/$p"
done
cp "$here/_headers" "$out/public/_headers"
cd "$out"
echo "== static assets: $(find public -type f | wc -l) files, $(du -sh public | cut -f1)"
echo "== R2 objects: $(find r2 -type f | wc -l) files, $(du -sh r2 | cut -f1)"
find r2 -type f | sed 's|^r2/||' | sort
