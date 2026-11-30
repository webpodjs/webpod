#!/bin/sh
# Builds dist/: worker.js + rpc.js, the wasm module (pkg/) and a copy of @webpodjs/abi (abi/).
# Requires the wasm32 target and wasm-bindgen-cli matching Cargo.lock.
set -eu
cd "$(dirname "$0")"
root=../..
profile=${PROFILE:-release}
(cd $root && cargo build -q -p webpod-fs-wasm --target wasm32-unknown-unknown --profile "$profile")
rm -rf dist && mkdir -p dist/abi
wasm-bindgen --target web --out-dir dist/pkg "$root/target/wasm32-unknown-unknown/$profile/webpod_fs_wasm.wasm"
(cd $root && npm run build -w @webpodjs/abi >/dev/null)
cp $root/packages/abi/dist/*.js dist/abi/
cp src/*.js dist/
echo "built $(pwd)/dist (worker entry: dist/worker.js)"
