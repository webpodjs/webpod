#!/bin/sh
# wspin.c -> wspin.js (its three builds, base64): sh build.sh. Any clang with the wasm32 target and wasm-ld (no libc, no
# wasi-sdk: Ubuntu's clang 18 and lld 18 made these).
set -e
cd "$(dirname "$0")"
CC=${CC:-clang}
LD=${WASM_LD:-wasm-ld}
F="--target=wasm32 -Os -nostdlib -ffreestanding -fno-builtin -Wall -Wno-incompatible-library-redeclaration"
$CC $F -c -o wspin.o wspin.c
$LD --no-entry --export=_start --strip-all -o wspin.wasm wspin.o
$CC $F -DWASIX -c -o wspin-x.o wspin.c
$LD --no-entry --export=_start --strip-all -o wspin-x.wasm wspin-x.o
$CC $F -DTHREADS -DWASIX -matomics -mbulk-memory -c -o wspin-t.o wspin.c
$LD --no-entry --export=_start --export=wasi_thread_start --import-memory --shared-memory --max-memory=1048576 --strip-all -o wspin-t.wasm wspin-t.o
node -e '
const fs = require("fs"), b64 = (f) => fs.readFileSync(f).toString("base64");
const mod = (name, f) => "export const " + name + " = Uint8Array.from(atob(\"" + b64(f) + "\"), (c) => c.charCodeAt(0));\n";
fs.writeFileSync("wspin.js", "// wspin: built from wspin.c by build.sh; the modules, base64.\n" + mod("wspin", "wspin.wasm") + mod("wspinX", "wspin-x.wasm") + mod("wspinT", "wspin-t.wasm"));
'
rm -f wspin.o wspin-x.o wspin-t.o wspin.wasm wspin-x.wasm wspin-t.wasm
