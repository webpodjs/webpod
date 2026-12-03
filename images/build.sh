#!/bin/sh
# Builds the built-in images into dist/images/<name>/ (root.erofs, root.erofs.wpim, root.erofs.wpz,
# image.json, build.json). Usage: images/build.sh [name...]   (default: all)
# images/<name>/shares: host shares the image declares, one per line (webpod-build build --share; their 9P
# devices are in its boot snapshot's device layout).
# images/<name>/env: KEY=VALUE lines over the image's environment (webpod-build build --env).
# images/<name>/wpm: the image carries wpm at /usr/local/lib/node_modules/@webpodjs/wpm, from
# packages/host-exec/dist/wpm (npm run build -w @webpodjs/host-exec), and /usr/local/bin/wpm.
# images/<name>/tools: tool packages its pods get launchers for (webpod-build build --tools; a JSON list).
# Needs mkfs.erofs (erofs-utils >= 1.7) and network access to Docker Hub (blobs are cached).
# ENGINE=<engine dist>: also a boot snapshot of each, in <name>/boot/ (webpod-build snapshot; needs
# qemu-system-x86_64 8.2 and node), after images/<name>/warmup when there is one. It is tied to that
# engine build: make it again with each.
set -eu
cd "$(dirname "$0")/.."
out=${OUT:-dist/images}
names=${*:-$(ls images | grep -v '\.' )}
mkdir -p "$out"
cargo build -q --release -p webpod-build
for name in $names; do
  ref=$(grep -v '^#' "images/$name/source" | head -n 1)
  echo "== $name ($ref)"
  log="$out/$name.log"
  add=""
  [ -d "images/$name/add" ] && add="--add images/$name/add"
  if [ -f "images/$name/shares" ]; then
    for s in $(grep -v '^#' "images/$name/shares"); do add="$add --share $s"; done
  fi
  if [ -f "images/$name/wpm" ]; then
    wpm=packages/host-exec/dist/wpm
    [ -f "$wpm/bin/wpm.cjs" ] || { echo "images/$name carries wpm: build it first (npm run build -w @webpodjs/host-exec)"; exit 1; }
    layer="$out/.wpm-$name"
    rm -rf "$layer"
    mkdir -p "$layer/usr/local/lib/node_modules/@webpodjs" "$layer/usr/local/bin"
    cp -R "$wpm" "$layer/usr/local/lib/node_modules/@webpodjs/wpm"
    ln -s ../lib/node_modules/@webpodjs/wpm/bin/wpm.cjs "$layer/usr/local/bin/wpm"
    add="$add --add $layer"
  fi
  [ -f "images/$name/tools" ] && add="$add --tools images/$name/tools"
  set --
  if [ -f "images/$name/env" ]; then
    while IFS= read -r kv; do case $kv in '#'* | '') ;; *) set -- "$@" --env "$kv" ;; esac; done < "images/$name/env"
  fi
  # shellcheck disable=SC2086
  target/release/webpod-build build "$ref" -o "$out/$name" $add "$@" > "$log" 2>&1 || { cat "$log"; exit 1; }
  rm -rf "$out/.wpm-$name"
  rm -f "$log"
  if [ -n "${ENGINE:-}" ]; then
    # images/<name>/warmup: a command run before the snapshot, whose page cache it keeps.
    set -- snapshot "$out/$name" --engine "$ENGINE"
    [ -f "images/$name/warmup" ] && set -- "$@" --warmup "$(grep -v '^#' "images/$name/warmup" | head -n 1)"
    target/release/webpod-build "$@" > "$log" 2>&1 || { cat "$log"; exit 1; }
    rm -f "$log"
  fi
  python3 - "$out/$name/build.json" <<'EOF' 2>/dev/null || cat "$out/$name/build.json"
import json, sys
b = json.load(open(sys.argv[1]))
print(f"   {b['rootSize'] / 2**20:.1f} MiB, {b['entries']} entries, {b['layers']} layers, {b['mkfs']}")
EOF
  [ -f "$out/$name/boot/boot.json" ] && python3 - "$out/$name/boot/boot.json" <<'EOF' 2>/dev/null || true
import json, sys
b = json.load(open(sys.argv[1]))
print(f"   boot snapshot: agent ready in {b['timing']['agentReadyMs'] / 1000:.1f} s, RAM {b['ram']['packedBytes'] / 1e6:.1f} MB packed")
EOF
done
