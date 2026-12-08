#!/bin/sh
# tprobe: tprobe.c for wasm32-wasip1-threads with wasi-sdk 34's pthreads alone (no libwebpod-wasix: its imports are
# env.memory, wasi_snapshot_preview1 and wasi.thread-spawn, as a Rust program's std threads give it), linked with
# crt-cwd as the tool packages' are, into tprobe.js here (the module without its debug info, base64); and the same source
# for this machine (cc -pthread) into <native> (default ./tprobe-native), the harness's other side.
#   packages/host-exec/test/fixtures/tprobe/build.sh [<native>]
# WEBPOD_TOOLS: a checkout of https://github.com/webpodjs/webpod-tools (default ../webpod-tools beside this checkout).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
TOOLS=$(cd "${WEBPOD_TOOLS:-$here/../../../../../../webpod-tools}/scripts/tools" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
export TOOLS WORK
. "$TOOLS/common/toolchain.sh"
setup_wasi_sdk
setup_common
setup_common_threads
$WASI_CC_THREADS $WASI_CFLAGS -Wall -ffile-prefix-map="$here"=/tprobe "$here/tprobe.c" "$CRT_CWD_THREADS" $WASI_LIBS $WASI_THREADS_LDFLAGS -o "$WORK/tprobe.wasm"
"$WASI_SDK/bin/llvm-strip" --strip-debug -o "$WORK/tprobe.stripped" "$WORK/tprobe.wasm"
node -e '
  const fs = require("node:fs"), [wasm, out] = process.argv.slice(1);
  const b = fs.readFileSync(wasm);
  const size = "(" + b.length + " bytes, sha256 " + require("node:crypto").createHash("sha256").update(b).digest("hex") + ")";
  fs.writeFileSync(out, [
    "// tprobe: tprobe.c for wasm32-wasip1-threads with wasi-sdk 34 (its pthreads, no libwebpod-wasix), by build.sh here;",
    "// the module, base64 " + size + ". Its imports are env.memory (shared), wasi_snapshot_preview1 and wasi.thread-spawn.",
    "export const tprobe = Uint8Array.from(atob(\"" + b.toString("base64") + "\"), (c) => c.charCodeAt(0));",
    "",
  ].join("\n"));
' "$WORK/tprobe.stripped" "$here/tprobe.js"
cc -O2 -Wall -pthread -o "${1:-$here/tprobe-native}" "$here/tprobe.c"
