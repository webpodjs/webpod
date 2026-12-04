#!/bin/sh
# sockprobe.c -> sockprobe.js (the module, base64): WASI_SDK=<wasi-sdk 34's directory> sh build.sh. Natively, for what the
# harness expects: cc -O2 -o /tmp/sockprobe sockprobe.c
set -e
cd "$(dirname "$0")"
W=${WASI_SDK:-$HOME/.cache/webpod-tools/wasi-sdk-34.0-x86_64-linux}
"$W/bin/clang" --target=wasm32-wasip1 --sysroot="$W/share/wasi-sysroot" -Oz -s -Wno-unused-result -o sockprobe.wasm sockprobe.c
node -e '
const fs = require("fs"), b = fs.readFileSync("sockprobe.wasm").toString("base64");
fs.writeFileSync("sockprobe.js", "// sockprobe: wasix-lite step 3 test program, built from sockprobe.c by build.sh (wasi-sdk 34); the module, base64.\nexport const sockprobe = Uint8Array.from(atob(\"" + b + "\"), (c) => c.charCodeAt(0));\n");
'
rm sockprobe.wasm
