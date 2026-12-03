# CPython (scripts/tools/build.sh cpython <out>): upstream's tag built for wasm32-wasip1 by its own Platforms/WASI
# (needs a python3 >= 3.11 here), with the libraries the official WASI build leaves out linked in statically (zlib,
# bzip2, xz's liblzma, SQLite, OpenSSL 3.5; the bundled mpdecimal and expat), the crt and libwebpod-wasix: a program of
# abi "wasix-lite" (docs/design/wasix-lite.md §6), whose subprocess is posix_spawn (wasi.patch: _posixsubprocess's
# fork_exec on WASI), os.system and os.popen children, _socket and select sockets, ssl OpenSSL's. Its build Python,
# for this machine, is built with the same libraries: it compiles the standard library's bytecode and is the tests'
# native python3.15 (--native). (wasmtime: Platforms/WASI's configure names it as the host runner, which this build
# does not run: it has no wasix_32v1.)
# CPYTHON_THREADS=1, for its evaluation: the threads build instead, for
# wasm32-wasip1-threads with toolchain (WASI_CC_THREADS, WASI_THREADS_LDFLAGS, libwebpod-wasix's threads build),
# its libraries built for it too (a shared memory takes no object without atomics): threading's threads (pthreads on
# wasi-threads' thread-spawn), SQLite serialized, OpenSSL's threads; the same package otherwise.
if [ "${CPYTHON_THREADS:-}" = 1 ]; then
  setup_common_threads
  triple=wasm32-wasip1-threads wasm_cc=$WASI_CC_THREADS sqlite_threadsafe=1
else
  triple=wasm32-wasip1 wasm_cc=$WASI_CC sqlite_threadsafe=0
fi
setup_wasmtime
command -v python3 > /dev/null && python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' || die "cpython: building CPython for WASI needs a python3 >= 3.11"
src=$WORK/cpython
fetch_git https://github.com/python/cpython v3.15.2 5e58eaad7c58df58dfa8ea549c87996e01dd1077 "$src"
# wasi.patch: _posixsubprocess built on WASI, its fork_exec libwebpod-wasix's posix_spawn (subprocess.py's
# _can_fork_exec); pipe and sys/un.h, and IPv6, as configure finds them (Platforms/WASI's config.site and configure
# said none); posixmodule.h's sigset_t with pthread_sigmask alone, no sigwait (signal's pthread_sigmask, sigpending,
# valid_signals).
patch -s -d "$src" -p1 < "$TOOLS/cpython/wasi.patch"
# (the tag's version as git describes it, not "-dirty": its patched files taken as unchanged)
git -C "$src" update-index --assume-unchanged $(git -C "$src" diff --name-only)

# The libraries, for wasm32-wasip1 and for this machine (static; -fPIC: the build Python's modules are shared).
deps() {
  mode=$1 to=$2
  if [ "$mode" = wasm ]; then cc=$wasm_cc ar=$WASI_AR ranlib=$WASI_RANLIB cflags=$WASI_CFLAGS host=--host=wasm32-unknown-wasi
  else cc=cc ar=ar ranlib=ranlib cflags="-O2 -fPIC" host=; fi
  rm -rf "$to" && mkdir -p "$to/lib" "$to/include" "$to/src"
  unpack https://github.com/madler/zlib/releases/download/v1.3.2/zlib-1.3.2.tar.gz bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16 zlib-1.3.2.tar.gz "$to/src/zlib"
  (cd "$to/src/zlib" && CC="$cc" AR="$ar" RANLIB="$ranlib" CFLAGS="$cflags"./configure --static --prefix="$to" && make -j"$(nproc)" libz.a && make install) > "$to/zlib.log" 2>&1 || { tail -30 "$to/zlib.log"; exit 1; }
  unpack https://sourceware.org/pub/bzip2/bzip2-1.0.8.tar.gz ab5a03176ee106d3f0fa90e381da478ddae405918153cca248e682cd0c4a2269 bzip2-1.0.8.tar.gz "$to/src/bzip2"
  (cd "$to/src/bzip2" && make -j"$(nproc)" libbz2.a CC="$cc" AR="$ar" RANLIB="$ranlib" CFLAGS="$cflags -D_FILE_OFFSET_BITS=64" && cp libbz2.a "$to/lib/" && cp bzlib.h "$to/include/") > "$to/bzip2.log" 2>&1 || { tail -30 "$to/bzip2.log"; exit 1; }
  unpack https://github.com/tukaani-project/xz/releases/download/v5.8.4/xz-5.8.4.tar.gz 0014c7886930454fe8bd4228665b51af55eeae560ea135c9c4cd33f55b2591d9 xz-5.8.4.tar.gz "$to/src/xz"
  (cd "$to/src/xz" &&./configure $host --prefix="$to" --disable-shared --enable-static --disable-xz --disable-xzdec --disable-lzmadec --disable-lzmainfo --disable-lzma-links --disable-scripts --disable-doc --disable-nls --disable-threads CC="$cc" AR="$ar" RANLIB="$ranlib" CFLAGS="$cflags" && make -j"$(nproc)" && make install) > "$to/xz.log" 2>&1 || { tail -30 "$to/xz.log"; exit 1; }
  unpack https://sqlite.org/2026/sqlite-autoconf-3540100.tar.gz 926ef8d3eab93fbf6e06011901273eec076b25594a4e1cdadd50c987f4f6d64e sqlite-autoconf-3540100.tar.gz "$to/src/sqlite"
  $cc $cflags -DSQLITE_THREADSAFE=$sqlite_threadsafe -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_ENABLE_FTS4 -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_RTREE -DSQLITE_ENABLE_MATH_FUNCTIONS -DSQLITE_ENABLE_DBSTAT_VTAB -c "$to/src/sqlite/sqlite3.c" -o "$to/src/sqlite/sqlite3.o"
  rm -f "$to/lib/libsqlite3.a" && $ar rcs "$to/lib/libsqlite3.a" "$to/src/sqlite/sqlite3.o" && cp "$to/src/sqlite/sqlite3.h" "$to/include/"
  # OpenSSL's libraries (its apps need syslog), with its sockets (ssl's SSL_set_fd) and threads (CPython asks for
  # OPENSSL_THREADS: wasi-libc's pthreads of one thread), without its thread pool (pthread_exit), engines, modules,
  # assembly or QUIC (socketpair); its directory /etc/ssl as Alpine's; its build information fixed (no paths, no date).
  unpack https://github.com/openssl/openssl/releases/download/openssl-3.5.10/openssl-3.5.10.tar.gz 809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03 openssl-3.5.10.tar.gz "$to/src/openssl"
  osslopts="no-asm no-shared no-dso no-afalgeng no-engine no-async no-ui-console no-tests no-secure-memory no-ktls no-module no-docs no-quic no-thread-pool no-default-thread-pool --prefix=/usr --openssldir=/etc/ssl --libdir=lib"
  if [ "$mode" = wasm ] && [ "$triple" = wasm32-wasip1-threads ]; then
    # (the threads build: Configure's -pthread kept, as wasi-libc's threads build has errno a thread's)
    (cd "$to/src/openssl" && CC="$WASI_SDK/bin/clang" AR="$ar" RANLIB="$ranlib"./Configure linux-generic32 $osslopts \
      CFLAGS="--target=$triple --sysroot=$WASI_SDK/share/wasi-sysroot $cflags -D_WASI_EMULATED_MMAN $WEBPOD_WASIX_CFLAGS" \
      LDFLAGS="--target=$triple --sysroot=$WASI_SDK/share/wasi-sysroot") > "$to/openssl.log" 2>&1 || { tail -30 "$to/openssl.log"; exit 1; }
  elif [ "$mode" = wasm ]; then
    (cd "$to/src/openssl" && CC="$WASI_SDK/bin/clang" AR="$ar" RANLIB="$ranlib"./Configure linux-generic32 $osslopts \
      CFLAGS="--target=wasm32-wasip1 --sysroot=$WASI_SDK/share/wasi-sysroot $cflags -D_WASI_EMULATED_MMAN $WEBPOD_WASIX_CFLAGS" \
      LDFLAGS="--target=wasm32-wasip1 --sysroot=$WASI_SDK/share/wasi-sysroot" &&
      # (no -pthread, Configure's for its linux targets: for wasm32 it makes errno a thread-local of shared memory's,
      # another variable than wasi-libc's errno, and every socket's EAGAIN a fatal error)
      sed -i -e 's/^CNF_CFLAGS=-pthread$/CNF_CFLAGS=/' -e 's/^CNF_CXXFLAGS=\(.*\) -pthread$/CNF_CXXFLAGS=\1/' -e 's/^CNF_EX_LIBS=-ldl -pthread$/CNF_EX_LIBS=/' Makefile &&
      ! grep -q -- '-pthread' Makefile) > "$to/openssl.log" 2>&1 || { tail -30 "$to/openssl.log"; echo "openssl: -pthread left in its Makefile"; exit 1; }
  else
    (cd "$to/src/openssl" && CC="$cc" AR="$ar" RANLIB="$ranlib" CFLAGS="$cflags"./Configure $osslopts) > "$to/openssl.log" 2>&1 || { tail -30 "$to/openssl.log"; exit 1; }
  fi
  (cd "$to/src/openssl" && SOURCE_DATE_EPOCH=0 perl util/mkbuildinf.pl "$mode build (wasi-sdk $WASI_SDK_VERSION)" openssl > crypto/buildinf.h &&
    make -j"$(nproc)" build_generated && make -j"$(nproc)" libcrypto.a libssl.a && cp libcrypto.a libssl.a "$to/lib/" && cp -R include/openssl "$to/include/") >> "$to/openssl.log" 2>&1 || { tail -30 "$to/openssl.log"; exit 1; }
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
wasi "$WORK/deps-native" - configure-build-python --quiet -- --with-system-libmpdec=no --disable-test-modules --with-openssl="$WORK/deps-native"
wasi - - make-build-python --quiet
# The host: wasix-include's declarations (configure's checks too), libwebpod-wasix before wasi-libc (its mmap too:
# sys/mman.h with _WASI_EMULATED_MMAN, for the mmap module); its make by hand, as Platforms/WASI's make-host would run
# the python.wasm it made on wasmtime, which has no wasix_32v1.
if [ "$triple" = wasm32-wasip1-threads ]; then
  # (the threads build: the target and -pthread in CFLAGS and LDFLAGS, which configure's checks and the link take,
  # and the threads build's crt, libwebpod-wasix and memory; configure's host stays wasm32-wasip1, as config.sub has
  # no wasm32-wasip1-threads; not configure's --enable-wasm-pthreads, whose target wasm32-wasi-threads has no sysroot
  # in wasi-sdk 34)
  CFLAGS="--target=$triple -pthread" CPPFLAGS="$WEBPOD_WASIX_CFLAGS -D_WASI_EMULATED_MMAN" LIBS="$WEBPOD_WASIX_THREADS_LIBS" wasi "$WORK/deps-wasm" "-Wl,$CRT_CWD_THREADS --target=$triple -pthread $WASI_THREADS_LDFLAGS" configure-host --quiet -- --with-system-libmpdec=no --disable-test-modules --with-openssl="$WORK/deps-wasm"
else
  CPPFLAGS="$WEBPOD_WASIX_CFLAGS -D_WASI_EMULATED_MMAN" LIBS="$WEBPOD_WASIX_LIBS" wasi "$WORK/deps-wasm" "-Wl,$CRT_CWD" configure-host --quiet -- --with-system-libmpdec=no --disable-test-modules --with-openssl="$WORK/deps-wasm"
fi
SOURCE_DATE_EPOCH=$(git -C "$src" log -1 --pretty=%ct) make -C "$src/cross-build/wasm32-wasip1" -j"$(nproc)" all > "$WORK/logs/make-host.log" 2>&1 || { grep -B2 -A3 -E "error:|Error " "$WORK/logs/make-host.log" | head -60; exit 1; }
build_py=$src/cross-build/$(cd "$src" && python3 -c 'import sysconfig; print(sysconfig.get_config_var("BUILD_GNU_TYPE"))')/python
stage=$WORK/stage
rm -rf "$stage"
make -C "$src/cross-build/wasm32-wasip1" install DESTDIR="$stage" prefix=/ COMPILEALL_OPTS=-j0 > "$WORK/logs/install.log" 2>&1 || { tail -40 "$WORK/logs/install.log"; exit 1; }

# The package: python.wasm without its debug info (its function names kept, for traps), the standard library as one
# zip (stdlib-zip.py), the directories getpath looks for (lib-dynload: empty, the modules are built in).
"$WASI_SDK/bin/llvm-strip" --strip-debug -o "$PKG/bin/python.wasm" "$stage/bin/python3.15.wasm"
lib=$stage/lib/python3.15
# (the configuration's paths, which sysconfig reports, without this machine's: the work tree's, the toolchain's and
# the checkout's, wasix-include's -I)
grep -rlI -e "$WORK" -e "$TOOLS_CACHE" -e "$TOOLS" "$lib" | xargs -r sed -i -e "s#$WORK#/build#g" -e "s#$TOOLS_CACHE#/toolchain#g" -e "s#$TOOLS#/tools#g"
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
