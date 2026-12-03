# uutils coreutils (scripts/tools/build.sh coreutils <out>): upstream's tag, its lockfile, its release profile and the
# utilities it builds for WASI (--no-default-features --features feat_wasm), for wasm32-wasip1 with the crt.
setup_rust
src=$WORK/coreutils
fetch_git https://github.com/uutils/coreutils 0.13.0 07b76df463390fd56856725201ae52df5df0a063 "$src"
(cd "$src" && $CARGO build --locked --release --no-default-features --features feat_wasm --target wasm32-wasip1)
cp "$src/target/wasm32-wasip1/release/coreutils.wasm" "$PKG/bin/coreutils.wasm"
mkdir -p "$PKG/licenses"
cp "$src/LICENSE" "$PKG/licenses/LICENSE"
node "$TOOLS/common/rust-notice.mjs" "$src" "$PKG/licenses/THIRD-PARTY.md" --no-default-features --features feat_wasm
# The manifest's commands are the program's utilities but those tool.json's notes leave out.
list=$(node --no-warnings -e '
  const { WASI } = require("node:wasi");
  const w = new WASI({ version: "preview1", args: ["coreutils", "--list"], returnOnExit: true });
  w.start(new WebAssembly.Instance(new WebAssembly.Module(require("node:fs").readFileSync(process.argv[1])), w.getImportObject()));
' "$PKG/bin/coreutils.wasm")
node -e '
  const m = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).webpod.commands;
  const left = ["[", "arch", "hostid", "nproc", "tty", "uname"];
  const want = process.argv[2].split(/\s+/).filter((u) => u && !left.includes(u)).sort().join(" ");
  const have = Object.keys(m).filter((c) => c !== "coreutils").sort().join(" ");
  if (want !== have) { console.error("coreutils: the manifest is not the build'"'"'s utilities\n  build:    " + want + "\n  manifest: " + have); process.exit(1); }
' "$TOOLS/coreutils/tool.json" "$list"
# The package's complete source: what this fetched (common/toolchain.sh).
source_offer
if [ -n "$NATIVE" ]; then
  (cd "$src" && $CARGO build --locked --release --no-default-features --features feat_wasm)
  cp "$src/target/release/coreutils" "$NATIVE/coreutils"
  for u in $list; do [ "$u" = "[" ] || ln -sf coreutils "$NATIVE/$u"; done
fi
