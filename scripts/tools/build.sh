#!/bin/sh
# The tool packages, @webpodjs/tool-<name> (scripts/tools/README.md):
#   scripts/tools/build.sh <tool> <out> [--native]
# builds <tool>/ (its tool.json and build.sh) into <out>/pkg/<tool>/ and packs it: <out>/webpodjs-tool-<name>-<version>.tgz,
# its line in <out>/SHA256SUMS, and its complete source, <out>/sources/webpodjs-tool-<name>-<version>-source.tar.
# --native also builds the same source for this machine into <out>/native/<tool>/ (what common/test.mjs compares the
# wasm's output with). The work tree is <out>/work/<tool>/ (WORK=<dir> for another).
set -eu
TOOLS=$(cd "$(dirname "$0")" && pwd)
[ $# -ge 2 ] || { echo "usage: $0 <tool> <out> [--native]" >&2; exit 2; }
tool=$1
[ -f "$TOOLS/$tool/tool.json" ] && [ -f "$TOOLS/$tool/build.sh" ] || { echo "no tool $tool in $TOOLS" >&2; exit 2; }
mkdir -p "$2" && OUT=$(cd "$2" && pwd)
NATIVE=
[ "${3:-}" = --native ] && NATIVE=$OUT/native/$tool
WORK=${WORK:-$OUT/work/$tool}
PKG=$OUT/pkg/$tool
rm -rf "$PKG" && mkdir -p "$WORK" "$PKG/bin"
[ -z "$NATIVE" ] || { rm -rf "$NATIVE" && mkdir -p "$NATIVE"; }
export TOOLS OUT WORK PKG NATIVE
. "$TOOLS/common/toolchain.sh"
# A package of upstream's build as it is (tool.json's toolchain "none": Pyodide's) builds nothing for wasm32-wasip1.
if [ "$(node -p "require(process.argv[1]).toolchain" "$TOOLS/$tool/tool.json")" != none ]; then
  setup_wasi_sdk
  setup_common
fi
# The tool's build: its sources into $WORK, its files into $PKG (bin/*.wasm, licenses/), the native build into $NATIVE;
# what it fetches is its source's (source_offer), the toolchains' above not.
SOURCES_LOG=$WORK/.sources
: > "$SOURCES_LOG" && rm -f "$WORK/.source-offer"
. "$TOOLS/$tool/build.sh"
node "$TOOLS/common/pack.mjs" "$TOOLS/$tool" "$PKG" "$OUT"
# Its complete source: <out>/sources/webpodjs-tool-<name>-<version>-source.tar (common/toolchain.sh).
source_tar
