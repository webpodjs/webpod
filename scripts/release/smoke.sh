#!/bin/sh
# The quick start (docs/quickstart.md) against a release's assets: a Vite + React app that installs
# the npm tarballs, with the engine and the node image unpacked next to it; vite build, vite
# preview, then headless Chromium boots the pod (from the image's boot snapshot) and runs node.
# Usage: scripts/release/smoke.sh <assets dir>: build-assets.sh's output (or the GitHub release's files) with the
# node image of webpodjs/webpod-images' release of the version (webpod-image-node-<version>.tar.zst, its release.sh's
# output), which runs it in its release workflow. Needs node 22 and Playwright's Chromium (npx playwright install chromium).
# SMOKE_PREVIEW: where the preview runs. relay (a release's default): the SDK's default preview
# origin, https://{id}.webpodsandbox.top/v<version>/, which docs/contributing/release.md deploys (step 5) before
# webpod-images tags its release; app (a release candidate's default, whose relay is never deployed): the app's own origin
# (the vite plugin's previewOrigin: false), which needs no site. SMOKE_KEEP=1 keeps the app's directory.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
assets=$(cd "${1:?usage: smoke.sh <assets dir>}" && pwd)
version=$(basename "$(ls "$assets"/webpodjs-sdk-*.tgz)" .tgz); version=${version#webpodjs-sdk-}
case $version in *-*) dflt=app ;; *) dflt=relay ;; esac
export SMOKE_PREVIEW=${SMOKE_PREVIEW:-$dflt}
app=$(mktemp -d)
# The app (its node_modules: some 660 MB) goes at the end, unless SMOKE_KEEP=1.
[ "${SMOKE_KEEP:-}" = 1 ] || trap 'rm -rf "$app"' EXIT
echo "== app in $app (version $version, preview: $SMOKE_PREVIEW)"
mkdir -p "$app/engine" "$app/images/node" "$app/src"
zstd -q -dc "$assets"/webpod-engine-qemu-wasm-*.tar.zst | tar -x -C "$app/engine"
zstd -q -dc "$assets"/webpod-image-node-*.tar.zst | tar -x -C "$app/images/node"
cp "$here/smoke/index.html" "$here/smoke/vite.config.js" "$app/"
cp "$here/smoke/main.jsx" "$here/smoke/App.jsx" "$app/src/"
tgz() { ls "$assets"/webpodjs-"$1"-*.tgz; }
cat > "$app/package.json" <<EOF
{
  "name": "webpod-smoke",
  "private": true,
  "type": "module",
  "dependencies": {
    "@webpodjs/sdk": "file:$(tgz sdk)",
    "@webpodjs/react": "file:$(tgz react)",
    "@webpodjs/vite-plugin": "file:$(tgz vite-plugin)",
    "@webpodjs/fs-worker": "file:$(tgz fs-worker)",
    "@webpodjs/net-worker": "file:$(tgz net-worker)",
    "@xterm/xterm": "^6.0.0",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  },
  "devDependencies": { "vite": "^8.4.0", "@vitejs/plugin-react": "^6.0.0" }
}
EOF
cd "$app"
npm install --no-audit --no-fund
npx vite build
# vite itself, not npx: the trap's kill must end the server, or the next run's check finds this one.
./node_modules/.bin/vite preview --port 4180 --strictPort > preview.log 2>&1 &
preview=$!
trap 'kill $preview 2>/dev/null || true; [ "${SMOKE_KEEP:-}" = 1 ] || rm -rf "$app"' EXIT
for _ in $(seq 50); do curl -sf -o /dev/null http://localhost:4180/ && break; sleep 0.2; done
kill -0 $preview 2>/dev/null || { cat preview.log >&2; echo "smoke: vite preview did not start (port 4180 in use?)" >&2; exit 1; }
node "$here/smoke/check.mjs" http://localhost:4180/
