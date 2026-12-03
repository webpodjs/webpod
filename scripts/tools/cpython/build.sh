# CPython (scripts/tools/build.sh cpython <out>): upstream's tag built for wasm32-wasip1 by its own Platforms/WASI
# (needs a python3 >= 3.11 here, and wasmtime, which runs the build's python.wasm while it builds), with the libraries
# the official WASI build leaves out linked in statically (zlib, bzip2, xz's liblzma, SQLite; the bundled mpdecimal
# and expat), and the crt. Its build Python, for this machine, is built with the same libraries: it compiles the
# standard library's bytecode and is the tests' native python3.15 (--native).
setup_wasmtime
command -v python3 > /dev/null && python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' || die "cpython: building CPython for WASI needs a python3 >= 3.11"
src=$WORK/cpython
fetch_git https://github.com/python/cpython v3.15.2 5e58eaad7c58df58dfa8ea549c87996e01dd1077 "$src"

# The libraries, for wasm32-wasip1 and for this machine (static; -fPIC: the build Python's modules are shared).
deps() {
  mode=$1 to=$2
  if [ "$mode" = wasm ]; then cc=$WASI_CC ar=$WASI_AR ranlib=$WASI_RANLIB cflags=$WASI_CFLAGS host=--host=wasm32-unknown-wasi
  else cc=cc ar=ar ranlib=ranlib cflags="-O2 -fPIC" host=; fi
  rm -rf "$to" && mkdir -p "$to/lib" "$to/include" "$to/src"
  unpack https://github.com/madler/zlib/releases/download/v1.3.2/zlib-1.3.2.tar.gz bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16 zlib-1.3.2.tar.gz "$to/src/zlib"
  (cd "$to/src/zlib" && CC="$cc" AR="$ar" RANLIB="$ranlib" CFLAGS="$cflags" ./configure --static --prefix="$to" && make -j"$(nproc)" libz.a && make install) > "$to/zlib.log" 2>&1 || { tail -30 "$to/zlib.log"; exit 1; }
  unpack https://sourceware.org/pub/bzip2/bzip2-1.0.8.tar.gz ab5a03176ee106d3f0fa90e381da478ddae405918153cca248e682cd0c4a2269 bzip2-1.0.8.tar.gz "$to/src/bzip2"
  (cd "$to/src/bzip2" && make -j"$(nproc)" libbz2.a CC="$cc" AR="$ar" RANLIB="$ranlib" CFLAGS="$cflags -D_FILE_OFFSET_BITS=64" && cp libbz2.a "$to/lib/" && cp bzlib.h "$to/include/") > "$to/bzip2.log" 2>&1 || { tail -30 "$to/bzip2.log"; exit 1; }
  unpack https://github.com/tukaani-project/xz/releases/download/v5.8.4/xz-5.8.4.tar.gz 0014c7886930454fe8bd4228665b51af55eeae560ea135c9c4cd33f55b2591d9 xz-5.8.4.tar.gz "$to/src/xz"
  (cd "$to/src/xz" && ./configure $host --prefix="$to" --disable-shared --enable-static --disable-xz --disable-xzdec --disable-lzmadec --disable-lzmainfo --disable-lzma-links --disable-scripts --disable-doc --disable-nls --disable-threads CC="$cc" AR="$ar" RANLIB="$ranlib" CFLAGS="$cflags" && make -j"$(nproc)" && make install) > "$to/xz.log" 2>&1 || { tail -30 "$to/xz.log"; exit 1; }
  unpack https://sqlite.org/2026/sqlite-autoconf-3540100.tar.gz 926ef8d3eab93fbf6e06011901273eec076b25594a4e1cdadd50c987f4f6d64e sqlite-autoconf-3540100.tar.gz "$to/src/sqlite"
  $cc $cflags -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_ENABLE_FTS4 -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_RTREE -DSQLITE_ENABLE_MATH_FUNCTIONS -DSQLITE_ENABLE_DBSTAT_VTAB -c "$to/src/sqlite/sqlite3.c" -o "$to/src/sqlite/sqlite3.o"
  rm -f "$to/lib/libsqlite3.a" && $ar rcs "$to/lib/libsqlite3.a" "$to/src/sqlite/sqlite3.o" && cp "$to/src/sqlite/sqlite3.h" "$to/include/"
}
deps wasm "$WORK/deps-wasm"
deps native "$WORK/deps-native"

# A step of Platforms/WASI (its log in $WORK/logs), configure seeing the libraries of <deps> and <ldflags> ("-": none).
# mpdecimal is the bundled one (configure's default is a system one); no test modules (_testcapi and the others, C
# modules the WASI build links into python.wasm, and Lib/test).
mkdir -p "$WORK/logs"
wasi() {
  deps=$1 ldflags=$2
  shift 2
  (
    if [ "$deps" != - ]; then
      export ZLIB_CFLAGS="-I$deps/include" ZLIB_LIBS="-L$deps/lib -lz" BZIP2_CFLAGS="-I$deps/include" BZIP2_LIBS="-L$deps/lib -lbz2" \
        LIBLZMA_CFLAGS="-I$deps/include" LIBLZMA_LIBS="-L$deps/lib -llzma" LIBSQLITE3_CFLAGS="-I$deps/include" LIBSQLITE3_LIBS="-L$deps/lib -lsqlite3 -lm"
    fi
    [ "$ldflags" = - ] || export LDFLAGS="$ldflags"
    cd "$src" && TMPDIR=$WORK/logs WASI_SDK_PATH=$WASI_SDK python3 Platforms/WASI "$@"
  ) || { tail -40 "$(ls -t "$WORK"/logs/cpython-wasi-*.log | head -1)"; exit 1; }
}
wasi "$WORK/deps-native" - configure-build-python --quiet -- --with-system-libmpdec=no --disable-test-modules
wasi - - make-build-python --quiet
wasi "$WORK/deps-wasm" "-Wl,$CRT_CWD" configure-host --quiet -- --with-system-libmpdec=no --disable-test-modules
wasi - - make-host --quiet
build_py=$src/cross-build/$(cd "$src" && python3 -c 'import sysconfig; print(sysconfig.get_config_var("BUILD_GNU_TYPE"))')/python
stage=$WORK/stage
rm -rf "$stage"
make -C "$src/cross-build/wasm32-wasip1" install DESTDIR="$stage" prefix=/ COMPILEALL_OPTS=-j0 > "$WORK/logs/install.log" 2>&1 || { tail -40 "$WORK/logs/install.log"; exit 1; }

# The package: python.wasm without its debug info (its function names kept, for traps), the standard library as one
# zip (stdlib-zip.py), the directories getpath looks for (lib-dynload: empty, the modules are built in).
"$WASI_SDK/bin/llvm-strip" --strip-debug -o "$PKG/bin/python.wasm" "$stage/bin/python3.15.wasm"
lib=$stage/lib/python3.15
# (the configuration's paths, which sysconfig reports, without this machine's)
grep -rlI -e "$WORK" -e "$TOOLS_CACHE" "$lib" | xargs -r sed -i -e "s#$WORK#/build#g" -e "s#$TOOLS_CACHE#/toolchain#g"
mkdir -p "$PKG/lib/python3.15/site-packages" "$PKG/lib/python3.15/lib-dynload"
"$build_py" "$TOOLS/cpython/stdlib-zip.py" "$lib" "$PKG/lib/python315.zip"
cp "$lib/site-packages/README.txt" "$PKG/lib/python3.15/site-packages/README.txt"
printf 'The extension modules of this build are built into python.wasm.\n' > "$PKG/lib/python3.15/lib-dynload/README.txt"
mkdir -p "$PKG/licenses"
cp "$src/LICENSE" "$PKG/licenses/CPython-LICENSE"
cp "$src/Modules/expat/COPYING" "$PKG/licenses/expat-COPYING"
sed -n '1,/^ \*\//p' "$src/Modules/_decimal/libmpdec/mpdecimal.h" > "$PKG/licenses/mpdecimal-LICENSE"
# HACL*'s (MIT) is the head of its sources; Doc/license.rst has the licenses of what else CPython incorporates.
sed -n '1,/^ \*\//p' "$src/Modules/_hacl/Hacl_Hash_SHA2.h" > "$PKG/licenses/HACL-LICENSE"
cp "$src/Doc/license.rst" "$PKG/licenses/CPython-license.rst"
cp "$WORK/deps-wasm/src/zlib/LICENSE" "$PKG/licenses/zlib-LICENSE"
cp "$WORK/deps-wasm/src/bzip2/LICENSE" "$PKG/licenses/bzip2-LICENSE"
cp "$WORK/deps-wasm/src/xz/COPYING" "$PKG/licenses/xz-COPYING"
cp "$WORK/deps-wasm/src/xz/COPYING.0BSD" "$PKG/licenses/xz-COPYING.0BSD"
sed -n '/^\*\* The author disclaims copyright/,/^\*\*\*\*\*\*/{p;/^\*\*\*\*\*\*/q}' "$WORK/deps-wasm/src/sqlite/sqlite3.c" > "$PKG/licenses/SQLITE-BLESSING"
# The package's complete source: what this fetched (common/toolchain.sh).
source_offer
if [ -n "$NATIVE" ]; then
  # The build Python, by its path in its build directory (where it finds the checkout's Lib: an argv[0] of "python3"
  # would have it search PATH for itself).
  for c in python3.15 cpython; do printf '#!/bin/sh\nexec %s "$@"\n' "$build_py" > "$NATIVE/$c" && chmod +x "$NATIVE/$c"; done
fi
