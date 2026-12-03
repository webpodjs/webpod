# ripgrep (scripts/tools/build.sh ripgrep <out>): upstream's tag, its lockfile, cargo's release-lto profile with PCRE2
# (as upstream's release binaries), for wasm32-wasip1 with the crt, wasi-stdin.patch and same-file-wasi.patch.
setup_rust
src=$WORK/ripgrep
fetch_git https://github.com/BurntSushi/ripgrep 16.0.0 669cb4c755db20b26c3af3d923c042ae224c7496 "$src"
git -C "$src" apply "$TOOLS/ripgrep/wasi-stdin.patch"
(cd "$src" && $CARGO fetch --locked)
# same-file (the lockfile's version, its checksum there) with an implementation for WASI: upstream has none, so
# following symbolic links (-L), which checks for loops with it, failed with "same-file is not supported".
unpack https://static.crates.io/crates/same-file/same-file-1.0.6.crate 93fc1dc3aaa9bfed95e02e6eadabb4baf7e3078b0bd1b4d7b6b0b68378900502 same-file-1.0.6.crate "$src/vendor/same-file"
patch -s -d "$src/vendor/same-file" -p1 < "$TOOLS/ripgrep/same-file-wasi.patch"
printf '\n[patch.crates-io]\nsame-file = { path = "vendor/same-file" }\n' >> "$src/Cargo.toml"
(cd "$src" && $CARGO update --offline -p same-file)
# PCRE2's JIT has no wasm backend (pcre2-sys turns it on everywhere but a few targets).
CFLAGS_wasm32_wasip1="$CFLAGS_wasm32_wasip1 -USUPPORT_JIT"
(cd "$src" && $CARGO build --frozen --profile release-lto --features pcre2 --target wasm32-wasip1)
cp "$src/target/wasm32-wasip1/release-lto/rg.wasm" "$PKG/bin/rg.wasm"
mkdir -p "$PKG/licenses"
cp "$src/COPYING" "$src/LICENSE-MIT" "$src/UNLICENSE" "$PKG/licenses/"
# PCRE2's license is the head of its sources (the crate has no LICENCE file of PCRE2's).
sed -n '1,/^\*\//p' "$(ls -d "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/pcre2-sys-0.2.10 | head -1)/upstream/src/pcre2_compile.c" > "$PKG/licenses/PCRE2-LICENCE"
node "$TOOLS/common/rust-notice.mjs" "$src" "$PKG/licenses/THIRD-PARTY.md" --features pcre2
# The package's complete source: what this fetched (common/toolchain.sh).
source_offer
if [ -n "$NATIVE" ]; then
  (cd "$src" && $CARGO build --frozen --profile release-lto --features pcre2)
  cp "$src/target/release-lto/rg" "$NATIVE/rg"
fi
