#!/bin/sh
# Builds the webpod.top demo (examples/mini-ide) into deploy/webpod-top/dist:
#   public/   Workers static assets: the page, Vite's assets, the engine, the FS and net Workers,
#             and _headers (their isolation and cache headers: they are answered without the Worker)
#   r2/       R2 objects, keyed by their URL path: the node image with its boot snapshot (read with
#             Range requests) and any other file over 25 MiB (the static assets limit)
# The webpod assets are served under webpod/v<version>/, so they can be cached for a year.
# The demo's fast mode (the default) runs its pods in the shared execution origin, webpodexec.top's
# webpod/v<version>/ (deploy/webpodexec-top: its engine, Workers, host-exec, npm's tree and images, node-fast's
# among them): webpod.top serves only the regular mode's node image. That version of webpodexec.top must be
# deployed first: the build checks that its node-fast boot snapshot is the one of <node-fast image dir>.
# Usage: deploy/webpod-top/build.sh <engine dist> <node image dir> <node-fast image dir> <version>
#   WEBPOD_EXEC_URL: another execution origin than https://webpodexec.top/webpod/v<version>/ (a local check).
#   WEBPOD_RELEASE_JSON: the release's release.json, checked against the images too.
# Needs the repository built first: npm install && npm run build, packages/fs-worker/build.sh,
# packages/net-worker/build.sh (docs/quickstart.md), and the engine and images of one release (their boot
# snapshots are bound to that engine).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
usage="usage: build.sh <engine dist> <node image dir> <node-fast image dir> <version>"
engine=$(cd "${1:?$usage}" && pwd)
image=$(cd "${2:?$usage}" && pwd)
fast=$(cd "${3:?$usage}" && pwd)
version=${4:?$usage}
version=${version#v}
exec_url=${WEBPOD_EXEC_URL:-https://webpodexec.top/webpod/v$version/}
[ -f "$engine/engine-manifest.json" ] || { echo "no engine-manifest.json in $engine" >&2; exit 1; }
for d in "$image" "$fast"; do
  [ -f "$d/root.erofs.wpim" ] || { echo "no root.erofs.wpim in $d" >&2; exit 1; }
  [ -f "$d/boot/boot.json" ] || { echo "no boot snapshot in $d (boot/boot.json)" >&2; exit 1; }
done
[ -f "$repo/packages/fs-worker/dist/worker.js" ] || { echo "build the FS Worker first (packages/fs-worker/build.sh)" >&2; exit 1; }

# The boot snapshots: bound to this engine (the regular mode boots it here), and node-fast's the one
# the execution origin serves for this version (the fast mode boots there, with its engine).
remote=$(mktemp)
trap 'rm -f "$remote"' EXIT
curl -fsS "${exec_url}images/node-fast/boot/boot.json" -o "$remote" ||
  { echo "${exec_url}images/node-fast/boot/boot.json: not there; deploy the execution origin's v$version first (deploy/webpodexec-top)" >&2; exit 1; }
node - "$engine" "$image" "$fast" "$remote" "${WEBPOD_RELEASE_JSON:-}" <<'EOF'
const { readFileSync } = require("node:fs");
const [engine, image, fast, remote, release] = process.argv.slice(2);
const json = (f) => JSON.parse(readFileSync(f, "utf8"));
const m = json(engine + "/engine-manifest.json");
const id = (m.engine ?? "qemu-wasm") + "@" + (typeof m.build === "string" ? m.build : m.build.commit + "+" + m.build.wasm);
const node = json(image + "/boot/boot.json").binding, nodeFast = json(fast + "/boot/boot.json").binding;
const problems = [];
if (node.engine !== id) problems.push("node's boot snapshot is bound to " + node.engine + ", the engine is " + id);
if (nodeFast.engine !== id) problems.push("node-fast's boot snapshot is bound to " + nodeFast.engine + ", the engine is " + id);
if (JSON.stringify(json(remote).binding) !== JSON.stringify(nodeFast)) problems.push("the execution origin's node-fast boot snapshot is another one (" + json(remote).binding.engine + ", image " + json(remote).binding.image + ")");
if (release) {
  const r = json(release);
  for (const [name, b] of [["node", node], ["node-fast", nodeFast]]) {
    const s = r.images?.[name]?.bootSnapshot;
    if (!s || s.engine !== b.engine || s.image !== b.image) problems.push(name + ": not the boot snapshot of " + release);
  }
}
if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
console.log("== boot snapshots: " + id + ", node-fast's as at the execution origin");
EOF

out=$here/dist
rm -rf "$out"
mkdir -p "$out/r2"
images=$(mktemp -d)
execout=$(mktemp -d)
trap 'rm -rf "$images" "$execout" "$remote"' EXIT
ln -s "$image" "$images/node"
ln -s "$fast" "$images/node-fast"
# The images are not copied (the plugin's copy.images): node goes to R2 below, node-fast is the
# execution origin's. The plugin's dist-exec/ (WEBPOD_EXEC_OUT) is not deployed.
(cd "$repo/examples/mini-ide" &&
  WEBPOD_ENGINE=$engine WEBPOD_IMAGES=$images WEBPOD_PATH="webpod/v$version" WEBPOD_EXEC_URL=$exec_url WEBPOD_EXEC_OUT=$execout \
    npx vite build --outDir "$out/public" --emptyOutDir)

# host-exec is the execution origin's (the fast mode's host processes run there), not webpod.top's.
rm -rf "$out/public/webpod/v$version/host-exec"
# The node image, without the raw boot memory and data disk (the FS Worker reads their .wpz).
mkdir -p "$out/r2/webpod/v$version/images/node"
(cd "$image" && find . -type f ! -name '*.log' | while read -r f; do
  case "$f" in ./boot/ram.img | ./boot/data.img) [ -f "$f.wpz" ] && continue ;; esac
  mkdir -p "$out/r2/webpod/v$version/images/node/$(dirname "$f")"
  cp "$f" "$out/r2/webpod/v$version/images/node/$f"
done)
cd "$out/public"
find . -type f -size +25M | sed 's|^\./||' | while read -r p; do
  mkdir -p "$out/r2/$(dirname "$p")"
  mv "$p" "$out/r2/$p"
done
cp "$here/_headers" "$out/public/_headers"
cd "$out"
echo "== static assets: $(find public -type f | wc -l) files, $(du -sh public | cut -f1)"
echo "== R2 objects: $(find r2 -type f | wc -l) files, $(du -sh r2 | cut -f1)"
find r2 -type f | sed 's|^r2/||' | sort
