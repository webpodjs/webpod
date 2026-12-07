#!/bin/sh
# What a tool package's pod test (tests/curl-pod.spec.ts: curl, tests/cpython-pod.spec.ts: cpython) fetches from a
# static root (WEBPOD_E2E_ROOTS), beside scripts/stage-pod.sh's: <out>/<name>/tool.tgz, @webpodjs/tool-<name>'s tarball
# (webpod-tools' scripts/tools/build.sh <name> <dir>).
#   sh scripts/stage-tool.sh <name> <webpodjs-tool-*.tgz> <out>
set -eu
[ $# -eq 3 ] || { echo "usage: $0 <name> <webpodjs-tool-*.tgz> <out>" >&2; exit 2; }
mkdir -p "$3/$1"
out=$(cd "$3/$1" && pwd)
cp "$2" "$out/tool.tgz"
echo "staged $out (tool.tgz)"
