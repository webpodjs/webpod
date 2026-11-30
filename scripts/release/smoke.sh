#!/bin/sh
# The quick start (docs/quickstart.md) against a release's assets: a Vite + React app that installs
# the npm tarballs, with the engine and the node image unpacked next to it; vite build, vite
# preview, then headless Chromium boots the pod (from the image's boot snapshot) and runs node.
# Usage: scripts/release/smoke.sh <assets dir> (from build-assets.sh). Needs node 22 and Playwright's
# Chromium (npx playwright install chromium).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
assets=$(cd "${1:?usage: smoke.sh <assets dir>}" && pwd)
app=$(mktemp -d)
echo "== app in $app"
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
npx vite preview --port 4180 --strictPort > preview.log 2>&1 &
preview=$!
trap 'kill $preview 2>/dev/null || true' EXIT
for _ in $(seq 50); do curl -sf -o /dev/null http://localhost:4180/ && break; sleep 0.2; done
node "$here/smoke/check.mjs" http://localhost:4180/
