#!/bin/sh
# Builds a release's assets into OUT (default dist/release/<version>):
#   webpod-engine-qemu-wasm-<version>.tar.zst   the engine dist (QEMU-Wasm, GPL-2.0; engine-manifest.json)
#   webpod-image-<name>-<version>.tar.zst       built-in images with their boot snapshots (boot/)
#   webpodjs-<package>-<version>.tgz             the npm packages (npm pack), FS/net Worker wasm included,
#                                                and the private ones (packed, never published: host-exec)
#   webpod-npm-tree-<version>.bin                npm's read-only tree for host processes (hostExec.tree), the
#                                                node image's own npm, corepack and yarn 1 (with the images step, when it
#                                                builds node)
#   release.json                                 index: engine build id, images, boot snapshot bindings
#   SHA256SUMS
# Usage: scripts/release/build-assets.sh <version> [OUT]
# STEPS (default "engine workers npm images sums") picks steps; IMAGES (default "base node node-fast python").
# ENGINE_DIST reuses an engine dist instead of building one (steps "images" needs an engine: its
# boot snapshots are bound to that build). Needs: Docker (engine), Rust with wasm32 + musl targets,
# wasm-bindgen-cli, clang (net Worker), node 22, erofs-utils >= 1.7 (mkfs.erofs, fsck.erofs), qemu-system-x86_64 8.2,
# zstd.
set -eu
cd "$(dirname "$0")/../.."
version=${1:?usage: build-assets.sh <version> [OUT]}
version=${version#v}
out=$(mkdir -p "${2:-dist/release/$version}" && cd "${2:-dist/release/$version}" && pwd)
steps=${STEPS:-engine workers npm images sums}
images=${IMAGES:-base node node-fast python}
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
  # host-node.js's chunks (packages/host-exec/README.md, "Chunks"): every one its build lists is in the package, which
  # the execution origin serves whole (deploy/webpodexec-top/build.sh); a process that needs a missing one falls back.
  tgz="$out/webpodjs-host-exec-$version.tgz"
  for f in $(node -e 'console.log(JSON.parse(require("fs").readFileSync("packages/host-exec/dist/host-node-chunks.json", "utf8")).map((c) => c.file).join(" "))'); do
    tar -tzf "$tgz" | grep -qx "package/dist/$f" || { echo "$tgz has no dist/$f (host-node-chunks.json lists it)" >&2; exit 1; }
  done
  ls "$out"/webpodjs-*.tgz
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
  # npm's tree for host processes: the node image's npm and corepack, the guest's versions, with
  # their links in /usr/local/bin (corepack enable finds its install directory by them; its pnpm and pnpx shims, which
  # node and node-fast have, so that the host runs them and `corepack enable pnpm` has nothing to write), its
  # wpm, and its yarn 1 (node:22-alpine's /opt/yarn-v<YARN_VERSION>) with the images' yarn and yarnpkg, links to
  # its bin/yarn.js, and their /usr/local/etc/yarnrc (yarn 1's settings: no check of its latest version).
  if [ -f "$work/node/root.erofs" ]; then
    fsck.erofs --extract="$work/node-root" --preserve-perms --no-preserve-owner "$work/node/root.erofs" > /dev/null
    r="$work/node-root/usr/local"
    yarn=$(readlink "$r/bin/yarn" || true)
    case "$yarn" in /opt/yarn-v*/bin/yarn.js) ;; *) yarn= ;; esac
    [ -n "$yarn" ] && [ -f "$work/node-root$yarn" ] || { echo "the node image's /usr/local/bin/yarn leads to '$(readlink "$r/bin/yarn")', not to a yarn 1 bin/yarn.js it has (images/<name>/add/usr/local/bin/yarn and yarnpkg: their target names node:22-alpine's YARN_VERSION)" >&2; exit 1; }
    yarn=${yarn%/bin/yarn.js}
    [ -f "$work/node-root/usr/local/etc/yarnrc" ] || { echo "the node image has no /usr/local/etc/yarnrc (images/<name>/add/usr/local/etc/yarnrc)" >&2; exit 1; }
    node packages/host-exec/test/npm-tree.mjs "$r/lib/node_modules/npm" /usr/local/lib/node_modules/npm \
      "$r/lib/node_modules/corepack" /usr/local/lib/node_modules/corepack \
      "$r/lib/node_modules/@webpodjs/wpm" /usr/local/lib/node_modules/@webpodjs/wpm \
      "$work/node-root$yarn" "$yarn" "$work/node-root/usr/local/etc/yarnrc" /usr/local/etc/yarnrc \
      "$r/bin/npm" /usr/local/bin/npm "$r/bin/npx" /usr/local/bin/npx "$r/bin/corepack" /usr/local/bin/corepack "$r/bin/wpm" /usr/local/bin/wpm \
      "$r/bin/pnpm" /usr/local/bin/pnpm "$r/bin/pnpx" /usr/local/bin/pnpx "$r/bin/yarn" /usr/local/bin/yarn "$r/bin/yarnpkg" /usr/local/bin/yarnpkg \
      "$out/webpod-npm-tree-$version.bin"
    # npm's changes for host processes (packages/host-exec/scripts/npm-patches.mjs: packuments kept gzipped in its
    # cache), after npm's own files, which they replace
    node packages/host-exec/scripts/npm-patches.mjs "$r/lib/node_modules/npm" "$work/npm-patches.bin"
    cat "$work/npm-patches.bin" >> "$out/webpod-npm-tree-$version.bin"
  fi
  rm -rf "$work"
fi

if has sums; then
  # release.json: the index (engine build, images, packages); fails when a boot snapshot is not
  # bound to this engine. The layout is flat, as on the GitHub release, so SHA256SUMS checks there too.
  node scripts/release/index.mjs "$out" "$version" > /dev/null
  (cd "$out" && find . -maxdepth 1 -type f \( -name "*-$version.tar.zst" -o -name "*-$version.tgz" -o -name "*-$version.bin" -o -name release.json \) | sed 's|^\./||' | sort | xargs sha256sum > SHA256SUMS)
  cat "$out/SHA256SUMS"
fi
