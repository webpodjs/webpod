#!/bin/sh
# Builds a release's assets into OUT (default dist/release/<version>):
#   webpod-engine-qemu-wasm-<version>.tar.zst   the engine dist (QEMU-Wasm, GPL-2.0; engine-manifest.json)
#   webpod-image-<name>-<version>.tar.zst       built-in images with their boot snapshots (boot/)
#   npm/webpod-<package>-<version>.tgz           the npm packages (npm pack), FS/net Worker wasm included
#   release.json                                 index: engine build id, images, boot snapshot bindings
#   SHA256SUMS
# Usage: scripts/release/build-assets.sh <version> [OUT]
# STEPS (default "engine workers npm images sums") picks steps; IMAGES (default "base node python").
# ENGINE_DIST reuses an engine dist instead of building one (steps "images" needs an engine: its
# boot snapshots are bound to that build). Needs: Docker (engine), Rust with wasm32 + musl targets,
# wasm-bindgen-cli, clang (net Worker), node 22, mkfs.erofs >= 1.7, qemu-system-x86_64 8.2, zstd.
set -eu
cd "$(dirname "$0")/../.."
version=${1:?usage: build-assets.sh <version> [OUT]}
version=${version#v}
out=$(mkdir -p "${2:-dist/release/$version}" && cd "${2:-dist/release/$version}" && pwd)
steps=${STEPS:-engine workers npm images sums}
images=${IMAGES:-base node python}
engine=${ENGINE_DIST:-$PWD/engines/qemu-wasm/dist}
has() { case " $steps " in *" $1 "*) return 0 ;; esac; return 1; }
pack() { # pack <dir> <tar.zst>: deterministic order and owner
  tar --sort=name --owner=0 --group=0 --numeric-owner -C "$1" -cf - "${3:-.}" | zstd -q -19 -T0 -o "$2" -f
}

if has engine; then
  echo "== engine"
  sh engines/qemu-wasm/build.sh "$engine"
  pack "$engine" "$out/webpod-engine-qemu-wasm-$version.tar.zst"
fi

if has workers; then
  echo "== FS and net Workers (wasm)"
  sh packages/fs-worker/build.sh
  sh packages/net-worker/build.sh
fi

if has npm; then
  echo "== npm packages $version"
  node scripts/release/version.mjs "$version"
  npm install --no-audit --no-fund
  npm run build
  mkdir -p "$out/npm"
  for dir in $(node -e 'import("./scripts/release/packages.mjs").then((m) => console.log(m.PACKAGES.map((p) => p.dir).join(" ")))'); do
    (cd "packages/$dir" && npm pack --silent --pack-destination "$out/npm" >/dev/null)
  done
  ls "$out/npm"
fi

if has images; then
  echo "== images: $images (boot snapshots for engine $engine)"
  [ -f "$engine/engine-manifest.json" ] || { echo "no engine at $engine (run the engine step or set ENGINE_DIST)" >&2; exit 1; }
  work=$(mktemp -d)
  # shellcheck disable=SC2086
  ENGINE="$engine" OUT="$work" images/build.sh $images
  for name in $images; do
    dir="$work/$name"
    # The raw RAM and data images of a boot snapshot are sparse and large; the FS Worker reads the
    # packed .wpz (as the Vite plugin's build output does).
    for f in "$dir"/boot/ram.img "$dir"/boot/data.img; do [ -f "$f.wpz" ] && rm -f "$f"; done
    pack "$dir" "$out/webpod-image-$name-$version.tar.zst"
  done
  rm -rf "$work"
fi

if has sums; then
  # release.json: the index (engine build, images, packages); fails when a boot snapshot is not
  # bound to this engine.
  node scripts/release/index.mjs "$out" "$version" > /dev/null
  (cd "$out" && find . -type f \( -name '*.tar.zst' -o -name '*.tgz' -o -name release.json \) | sed 's|^\./||' | sort | xargs sha256sum > SHA256SUMS)
  cat "$out/SHA256SUMS"
fi
