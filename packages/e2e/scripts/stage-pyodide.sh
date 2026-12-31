#!/bin/sh
# What tests/pyodide-pod.spec.ts fetches from a static root (WEBPOD_E2E_ROOTS), beside scripts/stage-pod.sh's:
# <out>/pyo/tool.tgz, @webpodjs/tool-pyodide's tarball (webpod-tools' scripts/tools/build.sh pyodide <dir>), and <out>/pyo/site.tar,
# flask, fastapi and uvicorn installed by the package's own pip (--target, natively: node 22, the network).
#   sh scripts/stage-pyodide.sh <webpodjs-tool-pyodide-*.tgz> <out>
set -eu
[ $# -eq 2 ] || { echo "usage: $0 <webpodjs-tool-pyodide-*.tgz> <out>" >&2; exit 2; }
mkdir -p "$2/pyo"
out=$(cd "$2/pyo" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
tar -xzf "$1" -C "$tmp"
cp "$1" "$out/tool.tgz"
# (in $tmp: the runtime mounts the host's directories it is run in, HOME's and a few others; a --target outside them
# would be its in-memory FS's)
(cd "$tmp" && HOME="$tmp/home" node "$tmp/package/bin/pip.mjs" --webpod-as pip install --target "$tmp/site" flask==3.1.3 fastapi==0.136.1 uvicorn==0.55.0)
[ -d "$tmp/site" ] || { echo "pip installed nothing in $tmp/site (node $(node --version))" >&2; exit 1; }
rm -rf "$tmp/site/bin"
tar -C "$tmp/site" -cf "$out/site.tar" .
echo "staged $out (tool.tgz, site.tar)"
