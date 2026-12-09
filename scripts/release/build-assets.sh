#!/bin/sh
# Builds a release's assets into OUT (default dist/release/<version>):
#   webpod-engine-qemu-wasm-<version>.tar.zst   the engine dist (QEMU-Wasm, GPL-2.0; engine-manifest.json)
#   webpodjs-<package>-<version>.tgz             the npm packages (npm pack), FS/net Worker wasm included,
#                                                and the private ones (packed, never published: host-exec)
#   release.json                                 index: engine build id, the packages
#   SHA256SUMS
# The built-in images with their boot snapshots for this engine, and npm's tree for host processes, are
# webpodjs/webpod-images' release of the same version, built from this one's (its release.sh).
# Usage: scripts/release/build-assets.sh <version> [OUT]
# STEPS (default "engine workers npm sums") picks steps. ENGINE_DIST reuses an engine dist instead of building one.
# Needs: Docker (engine), Rust with wasm32 + musl targets, wasm-bindgen-cli, clang (net Worker), node 22, zstd.
set -eu
cd "$(dirname "$0")/../.."
version=${1:?usage: build-assets.sh <version> [OUT]}
version=${version#v}
out=$(mkdir -p "${2:-dist/release/$version}" && cd "${2:-dist/release/$version}" && pwd)
steps=${STEPS:-engine workers npm sums}
engine=${ENGINE_DIST:-$PWD/engines/qemu-wasm/dist}
has() { case " $steps " in *" $1 "*) return 0 ;; esac; return 1; }
pack() { # pack <dir> <tar.zst>: deterministic order and owner; world-readable (served as is)
  tar --sort=name --owner=0 --group=0 --numeric-owner --mode=u+rw,go+rX,go-w -C "$1" -cf - "${3:-.}" | zstd -q -19 -T0 -o "$2" -f
}

if has engine; then
  echo "== engine"
  sh engines/qemu-wasm/build.sh "$engine"
  pack "$engine" "$out/webpod-engine-qemu-wasm-$version.tar.zst"
fi

if has workers; then
  echo "== FS and net Workers (wasm)"
  # (the net Worker's dist takes its src/worker.js's VERSION, which version.mjs sets: before its build)
  node scripts/release/version.mjs "$version" >/dev/null
  sh packages/fs-worker/build.sh
  sh packages/net-worker/build.sh
fi

if has npm; then
  echo "== npm packages $version"
  node scripts/release/version.mjs "$version"
  npm install --no-audit --no-fund
  npm run build
  # host-exec's build needs Node's source (~/.cache/webpod/node-src) and skips itself offline: a release
  # must have its dist.
  [ -f packages/host-exec/dist/worker.js ] || { echo "packages/host-exec/dist is not built (Node's source, packages/host-exec/README.md)" >&2; exit 1; }
  for dir in $(node -e 'import("./scripts/release/packages.mjs").then((m) => console.log([...m.PACKAGES, ...m.PRIVATE_PACKAGES].map((p) => p.dir).join(" ")))'); do
    (cd "packages/$dir" && npm pack --silent --pack-destination "$out" >/dev/null)
  done
  # host-node.js's chunks and node-lib.json's (packages/host-exec/README.md, "Chunks", "Node's lib in chunks"): every
  # one its build lists is in the package, which the execution origin serves whole (webpodjs/webpod-exec's build.sh); a
  # process that needs a missing one falls back.
  tgz="$out/webpodjs-host-exec-$version.tgz"
  for f in $(node -e 'console.log(JSON.parse(require("fs").readFileSync("packages/host-exec/dist/host-node-chunks.json", "utf8")).map((c) => c.file).join(" "))'); do
    tar -tzf "$tgz" | grep -qx "package/dist/$f" || { echo "$tgz has no dist/$f (host-node-chunks.json lists it)" >&2; exit 1; }
  done
  for f in $(node -e 'console.log([...new Set(Object.values(JSON.parse(require("fs").readFileSync("packages/host-exec/dist/node-lib.json", "utf8"))).filter((v) => typeof v !== "string").map((v) => v.chunk))].join(" "))'); do
    tar -tzf "$tgz" | grep -qx "package/dist/$f" || { echo "$tgz has no dist/$f (node-lib.json names it)" >&2; exit 1; }
  done
  ls "$out"/webpodjs-*.tgz
fi

if has sums; then
  # release.json: the index (engine build, packages). The layout is flat, as on the GitHub release, so SHA256SUMS
  # checks there too.
  node scripts/release/index.mjs "$out" "$version" > /dev/null
  (cd "$out" && find . -maxdepth 1 -type f \( -name "webpod-engine-*-$version.tar.zst" -o -name "*-$version.tgz" -o -name release.json \) | sed 's|^\./||' | sort | xargs sha256sum > SHA256SUMS)
  cat "$out/SHA256SUMS"
fi
