#!/bin/sh
# wxprobe: wxprobe.c for wasm32-wasip1 with wasi-sdk 34 and libwebpod-wasix, as a tool
# package's build has them (webpod-tools' scripts/tools/common/toolchain.sh: WEBPOD_WASIX_CFLAGS, WEBPOD_WASIX_LIBS), into wxprobe.js
# here (the module without its debug info, base64); the same for wasm32-wasip1-threads (the threads build:
# WASI_CC_THREADS, WEBPOD_WASIX_THREADS_LIBS, WASI_THREADS_LDFLAGS; its thread-* subcommands too) into
# wxprobe-threads.js; and the same source for this machine (cc -pthread: the thread-* subcommands too) into <native>
# (default ./wxprobe-native), the harness's other side.
#   packages/host-exec/test/fixtures/wxprobe/build.sh [<native>]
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
# js <wasm> <out> <name> <line>...: the module without its debug info, base64, as <out>'s export <name>, after the
# lines (a comment; {size} is the module's size and sha256)
js() {
  "$WASI_SDK/bin/llvm-strip" --strip-debug -o "$1.stripped" "$1"
  w=$1 o=$2 n=$3
  shift 3
  node -e '
    const fs = require("node:fs"), [wasm, out, name, ...lines] = process.argv.slice(1);
    const b = fs.readFileSync(wasm);
    const size = "(" + b.length + " bytes, sha256 " + require("node:crypto").createHash("sha256").update(b).digest("hex") + ")";
    fs.writeFileSync(out, [
      ...lines.map((l) => l.replace("{size}", size)),
      "export const " + name + " = Uint8Array.from(atob(\"" + b.toString("base64") + "\"), (c) => c.charCodeAt(0));",
      "",
    ].join("\n"));
  ' "$w.stripped" "$o" "$n" "$@"
}
$WASI_CC $WASI_CFLAGS $WEBPOD_WASIX_CFLAGS -Wall -ffile-prefix-map="$here"=/wxprobe "$here/wxprobe.c" "$CRT_CWD" $WEBPOD_WASIX_LIBS $WASI_LIBS -o "$WORK/wxprobe.wasm"
js "$WORK/wxprobe.wasm" "$here/wxprobe.js" wxprobe \
  "// wxprobe: the C test program of wasix-lite's first step (wxprobe.c: its subcommands, and how each ends), for" \
  "// wasm32-wasip1 with wasi-sdk 34 and libwebpod-wasix (webpod-tools' scripts/tools/common/webpod-wasix-*.c), by build.sh here; the" \
  "// module, base64 {size}. Its imports are" \
  "// wasi_snapshot_preview1 and the wasix_32v1 functions libwebpod-wasix calls; it exports __wasm_signal (docs/design/wasix-lite.md)."
$WASI_CC_THREADS $WASI_CFLAGS $WEBPOD_WASIX_CFLAGS -Wall -ffile-prefix-map="$here"=/wxprobe "$here/wxprobe.c" "$CRT_CWD_THREADS" $WEBPOD_WASIX_THREADS_LIBS $WASI_LIBS $WASI_THREADS_LDFLAGS -o "$WORK/wxprobe-threads.wasm"
js "$WORK/wxprobe-threads.wasm" "$here/wxprobe-threads.js" wxprobeThreads \
  "// wxprobe-threads: wxprobe.c's threads build, with its thread-* subcommands (wasix-lite's step 4), for" \
  "// wasm32-wasip1-threads with wasi-sdk 34 and libwebpod-wasix's threads build (toolchain.sh's setup_common_threads)," \
  "// by build.sh here; the module, base64 {size}. Its imports" \
  "// are env.memory (shared: each thread an instance on it), wasi_snapshot_preview1, wasi.thread-spawn and the wasix_32v1" \
  "// functions libwebpod-wasix calls; it exports memory, wasi_thread_start and __wasm_signal (docs/design/wasix-lite.md §2.4)."
cc -O2 -Wall -Wno-unused-result -pthread -o "${1:-$here/wxprobe-native}" "$here/wxprobe.c"
