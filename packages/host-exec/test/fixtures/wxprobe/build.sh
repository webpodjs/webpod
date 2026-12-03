#!/bin/sh
# wxprobe: wxprobe.c for wasm32-wasip1 with wasi-sdk 34 and libwebpod-wasix, as a tool
# package's build has them (scripts/tools/common/toolchain.sh: WEBPOD_WASIX_CFLAGS, WEBPOD_WASIX_LIBS), into wxprobe.js
# here (the module without its debug info, base64), and the same source for this machine (cc) into <native> (default
# ./wxprobe-native), the harness's other side.
#   packages/host-exec/test/fixtures/wxprobe/build.sh [<native>]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
TOOLS=$(cd "$here/../../../../../scripts/tools" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
export TOOLS WORK
. "$TOOLS/common/toolchain.sh"
setup_wasi_sdk
setup_common
$WASI_CC $WASI_CFLAGS $WEBPOD_WASIX_CFLAGS -Wall -ffile-prefix-map="$here"=/wxprobe "$here/wxprobe.c" "$CRT_CWD" $WEBPOD_WASIX_LIBS $WASI_LIBS -o "$WORK/wxprobe.wasm"
"$WASI_SDK/bin/llvm-strip" --strip-debug -o "$WORK/wxprobe.stripped.wasm" "$WORK/wxprobe.wasm"
node -e '
  const fs = require("node:fs"), [wasm, out] = process.argv.slice(1);
  const b = fs.readFileSync(wasm);
  fs.writeFileSync(out, [
    "// wxprobe: the C test program of wasix-lite'"'"'s first step (wxprobe.c: its subcommands, and how each ends), for",
    "// wasm32-wasip1 with wasi-sdk 34 and libwebpod-wasix (scripts/tools/common/webpod-wasix-*.c), by build.sh here; the",
    "// module, base64 (" + b.length + " bytes, sha256 " + require("node:crypto").createHash("sha256").update(b).digest("hex") + "). Its imports are",
    "// wasi_snapshot_preview1 and the wasix_32v1 functions libwebpod-wasix calls; it exports __wasm_signal (docs/design/wasix-lite.md).",
    "export const wxprobe = Uint8Array.from(atob(\"" + b.toString("base64") + "\"), (c) => c.charCodeAt(0));",
    "",
  ].join("\n"));
' "$WORK/wxprobe.stripped.wasm" "$here/wxprobe.js"
cc -O2 -Wall -Wno-unused-result -o "${1:-$here/wxprobe-native}" "$here/wxprobe.c"
