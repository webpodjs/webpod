#!/bin/sh
# Builds dist/, the files of webpodexec.top: the shared execution origin of webpod apps (docs/deploy.md,
# "Execution origin"), one directory per SDK version:
#   dist/public/webpod/v<version>/sdk/          @webpodjs/sdk's dist (exec-frame.html), and webpod-exec.json
#   dist/public/webpod/v<version>/engine/       the engine (its runtime files: guest/ and agent/ are in webpod-guest.data)
#   dist/public/webpod/v<version>/fs-worker/, net-worker/, host-exec/   the Workers (same-origin with the frame);
#                                               host-exec/tree.bin: npm's read-only tree (webpod-npm-tree-<version>.bin)
#   dist/r2/webpod/v<version>/images/<name>/    the images with their boot snapshots: R2 objects (root.erofs is 175 MB)
#   dist/public/_headers                        each version's headers, from its @webpodjs/vite-plugin (headers.mjs)
# Every version in `versions` is rebuilt from its GitHub release (a deploy replaces the whole set of static assets;
# its images are in R2 already); with <version> <release assets dir>, also that one, images included.
# Usage: deploy/webpodexec-top/build.sh [<version> <release assets dir>]
#   Older versions: gh release download (needs gh logged in to mirrorange/webpod), cached in
#   ${WEBPOD_RELEASE_CACHE:-~/.cache/webpod/releases}/v<version>.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
new=${1:-}
new=${new#v}
newdir=${2:-}
out=$here/dist
cache=${WEBPOD_RELEASE_CACHE:-$HOME/.cache/webpod/releases}
rm -rf "$out"
mkdir -p "$out/public" "$out/r2" "$out/plugins"
is_version() { echo "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; }
sha_check() { (cd "$1" && { shasum -a 256 -c --ignore-missing SHA256SUMS 2>/dev/null || sha256sum -c --ignore-missing SHA256SUMS; } > /dev/null) || { echo "$1: SHA256SUMS do not match" >&2; exit 1; }; }
fetch() { # fetch <version>: prints the directory of the release's assets this site needs, cached
  d=$cache/v$1
  if [ ! -f "$d/.complete" ]; then
    mkdir -p "$d"
    gh release download "v$1" --repo mirrorange/webpod -D "$d" --clobber -p SHA256SUMS -p "webpod-engine-qemu-wasm-$1.tar.zst" \
      -p "webpodjs-sdk-$1.tgz" -p "webpodjs-fs-worker-$1.tgz" -p "webpodjs-net-worker-$1.tgz" -p "webpodjs-host-exec-$1.tgz" \
      -p "webpodjs-vite-plugin-$1.tgz" -p "webpod-npm-tree-$1.bin" >&2
    sha_check "$d"
    touch "$d/.complete"
  fi
  echo "$d"
}
unpack() { # unpack <tgz> <dir>: the npm package's dist
  t=$(mktemp -d)
  tar -xzf "$1" -C "$t"
  mkdir -p "$2"
  cp -R "$t/package/dist/." "$2/"
  rm -rf "$t"
}
put() { # put <version> <assets dir> <images: 0|1>
  v=$1; d=$2; b=$out/public/webpod/v$v
  [ -f "$d/webpodjs-sdk-$v.tgz" ] || { echo "no webpodjs-sdk-$v.tgz in $d" >&2; exit 1; }
  [ -f "$d/webpodjs-host-exec-$v.tgz" ] || echo "warning: no webpodjs-host-exec-$v.tgz in $d (releases from 0.2.0 have it): pods there cannot run host processes" >&2
  mkdir -p "$b/engine"
  zstd -q -dc "$d/webpod-engine-qemu-wasm-$v.tar.zst" | tar -x -C "$b/engine"
  rm -rf "$b/engine/guest" "$b/engine/agent"
  unpack "$d/webpodjs-sdk-$v.tgz" "$b/sdk"
  [ -f "$b/sdk/exec-frame.html" ] || { echo "@webpodjs/sdk $v has no exec-frame.html (execution origins need 0.2.0 or later)" >&2; exit 1; }
  for p in fs-worker net-worker host-exec; do
    if [ -f "$d/webpodjs-$p-$v.tgz" ]; then unpack "$d/webpodjs-$p-$v.tgz" "$b/$p"; fi
  done
  # npm's tree for host processes (hostExec.tree's default in the frame: ../host-exec/tree.bin).
  if [ -f "$d/webpod-npm-tree-$v.bin" ] && [ -d "$b/host-exec" ]; then cp "$d/webpod-npm-tree-$v.bin" "$b/host-exec/tree.bin"
  elif [ -d "$b/host-exec" ]; then echo "warning: no webpod-npm-tree-$v.bin in $d: host processes there have no npm" >&2; fi
  unpack "$d/webpodjs-vite-plugin-$v.tgz" "$out/plugins/v$v"
  # Any app may embed it: browsers partition the frame's storage by the embedding site (docs/deploy.md).
  printf '{ "hosts": ["*"] }\n' > "$b/sdk/webpod-exec.json"
  find "$b" \( -name '*.map' -o -name '*.d.ts' \) -delete
  [ "$3" = 1 ] || return 0
  for img in "$d"/webpod-image-*-"$v".tar.zst; do
    [ -e "$img" ] || continue
    name=$(basename "$img" | sed "s/^webpod-image-//; s/-$v\.tar\.zst$//")
    mkdir -p "$out/r2/webpod/v$v/images/$name"
    zstd -q -dc "$img" | tar -x -C "$out/r2/webpod/v$v/images/$name"
    # The raw boot memory and data disk: the packed .wpz is what pods read.
    for raw in ram.img data.img; do
      if [ -f "$out/r2/webpod/v$v/images/$name/boot/$raw.wpz" ]; then rm -f "$out/r2/webpod/v$v/images/$name/boot/$raw"; fi
    done
  done
}
versions=""
for v in $(grep -v '^#' "$here/versions"); do
  is_version "$v" || { echo "versions: not a version: $v" >&2; exit 1; }
  [ "$v" = "$new" ] && continue
  put "$v" "$(fetch "$v")" 0
  versions="$versions $v"
done
if [ -n "$new" ]; then
  is_version "$new" || { echo "not a version: $new" >&2; exit 1; }
  [ -d "$newdir" ] || { echo "usage: build.sh [<version> <release assets dir>]" >&2; exit 1; }
  sha_check "$newdir"
  put "$new" "$newdir" 1
  versions="$versions $new"
fi
# shellcheck disable=SC2086
node "$here/headers.mjs" "$out" $versions > "$out/public/_headers"
echo "== dist/public: $(find "$out/public" -type f | wc -l | tr -d ' ') files, $(du -sh "$out/public" | cut -f1); dist/r2: $(find "$out/r2" -type f | wc -l | tr -d ' ') objects; versions$versions"
