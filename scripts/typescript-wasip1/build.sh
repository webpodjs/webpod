#!/bin/sh
# TypeScript 7.0.x's tsc for wasip1/wasm, as an npm package (@webpodjs/typescript-wasip1, the version TypeScript's):
# the upstream tag's Go source (microsoft/TypeScript, tsc/) built unmodified, the libs embedded, as TypeScript's own
# @typescript/typescript-wasip1-wasm is from 7.1 on (lib/tsc.wasm: host-exec's TSGO runner runs either,
# packages/host-exec/src/substitutes.js). Built twice, from empty build caches: the two must be the same bytes.
#   scripts/typescript-wasip1/build.sh <tag> <out dir> [<upstream checkout>]
# Writes <out>/webpodjs-typescript-wasip1-<version>.tgz (npm pack's name), <out>/SHA256SUMS and <out>/build-info.json. Needs git, node
# with npm, and a Go of 1.21 or later (it fetches the toolchain the source's go.mod names, GOTOOLCHAIN).
set -eu
tag=$1
out=$(mkdir -p "$2" && cd "$2" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
# This script's commit (the package says what made it).
webpod=$(git -C "$here" rev-parse HEAD 2>/dev/null || echo unknown)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
src=${3:-}
if [ -z "$src" ]; then
  src=$work/TypeScript
  git -c advice.detachedHead=false clone -q --depth 1 --branch "$tag" https://github.com/microsoft/TypeScript "$src"
fi
commit=$(git -C "$src" rev-parse HEAD)
cd "$src/tsc"
# The toolchain the module asks for: its toolchain line, else its go line (a release of the language version).
toolchain=$(go mod edit -json | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { const m = JSON.parse(s); let t = m.Toolchain || "go" + m.Go; if (/^go\d+\.\d+$/.test(t)) t += ".0"; console.log(t); })')
export GOTOOLCHAIN="$toolchain" GOOS=wasip1 GOARCH=wasm CGO_ENABLED=0 GOFLAGS=-mod=readonly
version=$(sed -n 's/^var version = "\(.*\)"$/\1/p' internal/core/version.go)
[ "v$version" = "$tag" ] || { echo "tag $tag, internal/core/version.go says $version" >&2; exit 1; }
for i in 1 2; do
  GOCACHE=$work/gocache$i go build -trimpath -ldflags='-s -w' -o "$work/tsc$i.wasm" ./cmd/tsgo
done
a=$(sha256sum "$work/tsc1.wasm" | cut -d' ' -f1)
b=$(sha256sum "$work/tsc2.wasm" | cut -d' ' -f1)
[ "$a" = "$b" ] || { echo "not reproducible: $a, then $b" >&2; exit 1; }
gover=$(go version | cut -d' ' -f3)
# The package: lib/tsc.wasm, upstream's LICENSE and NOTICE.txt, a package.json, a README.
pkg=$work/package
mkdir -p "$pkg/lib"
cp "$work/tsc1.wasm" "$pkg/lib/tsc.wasm"
cp LICENSE NOTICE.txt "$pkg/"
node "$here/package.mjs" "$pkg" "$version" "$tag" "$commit" "$gover" "$a" "$webpod"
(cd "$out" && npm pack --silent "$pkg" > /dev/null)
tgz=webpodjs-typescript-wasip1-$version.tgz
(cd "$out" && sha256sum "$tgz" > SHA256SUMS && sha256sum "$pkg/lib/tsc.wasm" | sed "s|$pkg/||" >> SHA256SUMS)
node -e 'console.log(JSON.stringify({ package: "@webpodjs/typescript-wasip1", version: process.argv[1], tag: process.argv[2], commit: process.argv[3], go: process.argv[4], wasmSha256: process.argv[5], webpod: process.argv[6] }, null, 2))' "$version" "$tag" "$commit" "$gover" "$a" "$webpod" > "$out/build-info.json"
echo "$out/$tgz: TypeScript $version ($tag $commit), $gover, lib/tsc.wasm $a"
