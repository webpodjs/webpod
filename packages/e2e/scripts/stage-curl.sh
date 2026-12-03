#!/bin/sh
# What tests/curl-pod.spec.ts fetches from a static root (WEBPOD_E2E_ROOTS), beside scripts/stage-pod.sh's:
# <out>/curl/tool.tgz, @webpodjs/tool-curl's tarball (scripts/tools/build.sh curl <dir>).
#   sh scripts/stage-curl.sh <webpodjs-tool-curl-*.tgz> <out>
set -eu
[ $# -eq 2 ] || { echo "usage: $0 <webpodjs-tool-curl-*.tgz> <out>" >&2; exit 2; }
mkdir -p "$2/curl"
out=$(cd "$2/curl" && pwd)
cp "$1" "$out/tool.tgz"
echo "staged $out (tool.tgz)"
