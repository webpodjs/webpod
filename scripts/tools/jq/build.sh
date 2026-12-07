# jq (scripts/tools/build.sh jq <out>): the release tarball, its bundled Oniguruma and decNumber, for wasm32-wasip1 with
# the crt (as upstream's static builds: --with-oniguruma=builtin).
src=$WORK/jq
unpack https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-1.8.2.tar.gz 71b8d6e8f5fe81f6c6d0d110e3892251f6ce76ed095abd315e26e6e1193af3af jq-1.8.2.tar.gz "$src"
# (-Wl,: libtool keeps an object of LDFLAGS out of its libraries' links, onig's and jq's own)
(cd "$src" && ./configure --host=wasm32-unknown-wasi --disable-shared --enable-static --disable-docs --disable-maintainer-mode --with-oniguruma=builtin \
  CC="$WASI_CC" AR="$WASI_AR" RANLIB="$WASI_RANLIB" CFLAGS="$WASI_CFLAGS" LDFLAGS="-Wl,$CRT_CWD $WASI_LIBS" > configure.log 2>&1 || { tail -30 config.log; exit 1; })
# jq --build-configuration prints configure's arguments (src/config_opts.inc, made by make when it is missing): ours
# without the build machine's paths.
printf '#define JQ_CONFIG "%s"\n' "--host=wasm32-wasip1 --disable-shared --enable-static --disable-docs --with-oniguruma=builtin (webpod scripts/tools/jq, wasi-sdk $WASI_SDK_VERSION)" > "$src/src/config_opts.inc"
make -C "$src" -j"$(nproc)" > "$src/make.log" 2>&1 || { tail -40 "$src/make.log"; exit 1; }
cp "$src/jq" "$PKG/bin/jq.wasm"
mkdir -p "$PKG/licenses"
cp "$src/COPYING" "$PKG/licenses/COPYING"
cp "$src/vendor/oniguruma/COPYING" "$PKG/licenses/Oniguruma-COPYING"
# The package's complete source: what this fetched (common/toolchain.sh).
source_offer
if [ -n "$NATIVE" ]; then
  nsrc=$WORK/jq-native
  unpack https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-1.8.2.tar.gz 71b8d6e8f5fe81f6c6d0d110e3892251f6ce76ed095abd315e26e6e1193af3af jq-1.8.2.tar.gz "$nsrc"
  (cd "$nsrc" && ./configure --disable-shared --enable-static --disable-docs --disable-maintainer-mode --with-oniguruma=builtin > configure.log 2>&1 && make -j"$(nproc)" > make.log 2>&1) || { tail -40 "$nsrc/make.log"; exit 1; }
  cp "$nsrc/jq" "$NATIVE/jq"
fi
