#!/bin/sh
# Builds the built-in images into dist/images/<name>/ (root.erofs, root.erofs.wpim, root.erofs.wpz,
# image.json, build.json). Usage: images/build.sh [name...]   (default: all)
# Needs mkfs.erofs (erofs-utils >= 1.7) and network access to Docker Hub (blobs are cached).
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
  # shellcheck disable=SC2086
  target/release/webpod-build build "$ref" -o "$out/$name" $add > "$log" 2>&1 || { cat "$log"; exit 1; }
  rm -f "$log"
  python3 - "$out/$name/build.json" <<'EOF' 2>/dev/null || cat "$out/$name/build.json"
import json, sys
b = json.load(open(sys.argv[1]))
print(f"   {b['rootSize'] / 2**20:.1f} MiB, {b['entries']} entries, {b['layers']} layers, {b['mkfs']}")
EOF
done
