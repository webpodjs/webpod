#!/bin/sh
# Stages what tests/tools-pod.spec.ts serves, in the roots of scripts/stage-pod.sh (engine, Workers):
#   <out>/images/node-fast  the node-fast image (its boot snapshot, its host shares)
#   <out>/tools/tree.bin    npm's read-only tree for host processes (the release's webpod-npm-tree-<version>.bin), with
#                           @webpodjs/host-exec's dist/wpm at /usr/local/lib/node_modules/@webpodjs/wpm if it has none
#                           (releases before 0.3.0-dev.3)
#   <out>/tools/pkgs/       the tool packages (webpodjs-tool-<name>-<version>.tgz) and pkgs.json, their file names
# Then: WEBPOD_E2E_POD=1 WEBPOD_E2E_ROOTS=<out> npx playwright test tests/tools-pod.spec.ts
set -eu
[ $# -eq 4 ] || { echo "usage: $0 <node-fast image dir> <npm-tree.bin> <dir of tool tgz> <out>" >&2; exit 2; }
here=$(cd "$(dirname "$0")/../../.." && pwd)
image=$(cd "$1" && pwd)
tree=$2
pkgs=$(cd "$3" && pwd)
mkdir -p "$4/images" "$4/tools/pkgs"
out=$(cd "$4" && pwd)
ln -sfn "$image" "$out/images/node-fast"
if grep -qa "/usr/local/lib/node_modules/@webpodjs/wpm/" "$tree"; then
  cp "$tree" "$out/tools/tree.bin"
else
  wpm=$here/packages/host-exec/dist/wpm
  [ -f "$wpm/bin/wpm.cjs" ] || { echo "no $wpm (npm run build -w @webpodjs/host-exec)" >&2; exit 1; }
  # entries are a sequence (src/ro-tree.js): wpm's after npm's
  node "$here/packages/host-exec/test/npm-tree.mjs" "$wpm" /usr/local/lib/node_modules/@webpodjs/wpm "$out/tools/wpm.bin" > /dev/null
  cat "$tree" "$out/tools/wpm.bin" > "$out/tools/tree.bin"
  rm "$out/tools/wpm.bin"
fi
rm -f "$out"/tools/pkgs/*.tgz
cp "$pkgs"/webpodjs-tool-*.tgz "$out/tools/pkgs/"
(cd "$out/tools/pkgs" && node -e 'console.log(JSON.stringify(require("fs").readdirSync(".").filter((f) => f.endsWith(".tgz")).sort()))' > pkgs.json)
echo "staged $out: $(cat "$out/tools/pkgs/pkgs.json")"
