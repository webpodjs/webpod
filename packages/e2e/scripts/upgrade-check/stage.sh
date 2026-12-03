#!/bin/sh
# Stages one release for run.mjs: <out>/{sdk,fs-worker,net-worker,host-exec,engine,images/<name>} from its assets (a
# GitHub release's files, or what scripts/release/build-assets.sh wrote): release.json, webpodjs-<pkg>-<v>.tgz,
# webpod-engine-qemu-wasm-<v>.tar.zst, webpod-image-<name>-<v>.tar.zst, webpod-npm-tree-<v>.bin (host-exec's tree.bin).
# Usage: sh stage.sh <assets dir> <out dir>
set -eu
[ $# -eq 2 ] || { echo "usage: $0 <assets dir> <out dir>" >&2; exit 2; }
src=$(cd "$1" && pwd)
mkdir -p "$2"
out=$(cd "$2" && pwd)
v=$(node -p "require('$src/release.json').version")
for p in sdk fs-worker net-worker host-exec; do
  rm -rf "$out/$p" "$out/.pkg"
  mkdir -p "$out/.pkg"
  tar -xzf "$src/webpodjs-$p-$v.tgz" -C "$out/.pkg"
  mv "$out/.pkg/package/dist" "$out/$p"
  rm -rf "$out/.pkg"
done
cp "$src/webpod-npm-tree-$v.bin" "$out/host-exec/tree.bin"
rm -rf "$out/engine"
mkdir -p "$out/engine"
zstd -dc "$src/webpod-engine-qemu-wasm-$v.tar.zst" | tar -x -C "$out/engine"
for f in "$src"/webpod-image-*-"$v".tar.zst; do
  [ -e "$f" ] || continue
  n=${f##*/webpod-image-}
  n=${n%-$v.tar.zst}
  rm -rf "$out/images/$n"
  mkdir -p "$out/images/$n"
  zstd -dc "$f" | tar -x -C "$out/images/$n"
done
echo "staged $v in $out: $(ls "$out/images" | tr '\n' ' ')"
