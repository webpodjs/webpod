#!/bin/sh
# xprobe.c -> xprobe.js (the module, base64): WASI_SDK=<wasi-sdk 34's directory> sh build.sh
set -e
cd "$(dirname "$0")"
W=${WASI_SDK:-$HOME/.cache/webpod-tools/wasi-sdk-34.0-x86_64-linux}
"$W/bin/clang" --target=wasm32-wasip1 --sysroot="$W/share/wasi-sysroot" -Oz -s -Wno-unused-result -o xprobe.wasm xprobe.c
node -e '
const fs = require("fs"), b = fs.readFileSync("xprobe.wasm").toString("base64");
fs.writeFileSync("xprobe.js", "// xprobe: wasix-lite step 1 test program, built from xprobe.c by build.sh (wasi-sdk 34); the module, base64.\nexport const xprobe = Uint8Array.from(atob(\"" + b + "\"), (c) => c.charCodeAt(0));\n");
'
rm xprobe.wasm
