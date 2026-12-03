# Valkey (scripts/tools/build.sh valkey <out>): valkey-wasm's tag (Valkey 9.1.1's source with its event loop and sockets
# bridged to the host) with wasi.patch (RDB saves in the process, valkey-server's arguments and files, exit and signals
# for the bridge, UTC), built by its own scripts/build.sh with our wasi-sdk (the build tree's paths out of the output,
# the objects linked in name order, with the crt's working directory), its bridge (bridge/valkey-server.ts) as
# JavaScript (node's type stripping), and our valkey-server and valkey-cli (server.mjs, cli.mjs). --native: Valkey's own
# valkey-server and valkey-cli of the same source, for this machine.
src=$WORK/valkey-wasm
fetch_git https://github.com/michaelkremenetsky/valkey-wasm v0.1.1 60e471dae1e5a37c58bc7a38352c7045c2f1ff3b "$src"
git -C "$src" apply "$TOOLS/valkey/wasi.patch"
# (stubs.c has its getpid: the host's, wasi.patch)
sed -i -e 's#^  -O2 -fno-strict-aliasing#  -O2 -ffile-prefix-map=$ROOT=/build -fno-strict-aliasing#' -e 's#"\$OUT"/obj/\*\.o#$(LC_ALL=C ls "$OUT"/obj/*.o) "$CRT_CWD"#' -e 's# -lwasi-emulated-getpid##' "$src/scripts/build.sh"
grep -q 'ffile-prefix-map' "$src/scripts/build.sh" && grep -q 'CRT_CWD' "$src/scripts/build.sh" && ! grep -q 'emulated-getpid' "$src/scripts/build.sh" || die "valkey: scripts/build.sh is not as expected"
(cd "$src" && WASI_SDK=$WASI_SDK bash scripts/build.sh > "$WORK/build.log" 2>&1) || { tail -40 "$WORK/build.log"; cat "$src/build/compile.err" "$src/build/link.err" | tail -40; exit 1; }
cp "$src/build/valkey.wasm" "$PKG/bin/valkey.wasm"
mkdir -p "$PKG/lib"
node --no-warnings -e '
  const fs = require("node:fs");
  const js = require("node:module").stripTypeScriptTypes(fs.readFileSync(process.argv[1], "utf8"), { mode: "strip" });
  fs.writeFileSync(process.argv[2], js);
' "$src/bridge/valkey-server.ts" "$PKG/lib/valkey-bridge.mjs"
cp "$TOOLS/valkey/server.mjs" "$TOOLS/valkey/cli.mjs" "$PKG/lib/"
mkdir -p "$PKG/licenses"
cp "$src/LICENSE" "$PKG/licenses/valkey-wasm-LICENSE"
cp "$src/src/COPYING" "$PKG/licenses/Valkey-COPYING"
sed -n '/Copyright/,/SOFTWARE\./p' "$src/src/deps/lua/COPYRIGHT" > "$PKG/licenses/Lua-COPYRIGHT" 2>/dev/null || cp "$src/src/deps/lua/COPYRIGHT" "$PKG/licenses/Lua-COPYRIGHT"
for f in hdr_histogram/LICENSE.txt hdr_histogram/COPYING.txt fpconv/LICENSE.txt; do
  cp "$src/src/deps/$f" "$PKG/licenses/$(dirname "$f")-$(basename "$f")" || die "valkey: no $f"
done
# The notices COPYING does not have: other authors' and other licenses' in the sources linked in, fast_float's (ffc.h).
node "$TOOLS/valkey/notices.cjs" "$src" "$PKG/licenses/NOTICES" || die "valkey: licenses/NOTICES"
# The package's complete source: what this fetched (common/toolchain.sh).
source_offer
if [ -n "$NATIVE" ]; then
  nsrc=$WORK/valkey-native
  rm -rf "$nsrc" && cp -r "$src/src" "$nsrc"
  # (one goal at a time: two in one parallel make race on the dependencies' build)
  for g in valkey-server valkey-cli; do
    make -C "$nsrc" -j"$(nproc)" "$g" MALLOC=libc BUILD_TLS=no USE_SYSTEMD=no >> "$WORK/native.log" 2>&1 || { tail -40 "$WORK/native.log"; exit 1; }
  done
  for c in valkey-server redis-server; do ln -sf "$nsrc/src/valkey-server" "$NATIVE/$c"; done
  for c in valkey-cli redis-cli; do ln -sf "$nsrc/src/valkey-cli" "$NATIVE/$c"; done
fi
