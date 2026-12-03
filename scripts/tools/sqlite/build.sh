# SQLite's shell (scripts/tools/build.sh sqlite <out>): the release's amalgamation (sqlite3.c, shell.c) with the options
# its configure gives the shell, FTS5 and zlib (.archive), for wasm32-wasip1 with the crt and webpod-posix (system()).
src=$WORK/sqlite
unpack https://sqlite.org/2026/sqlite-autoconf-3540100.tar.gz 926ef8d3eab93fbf6e06011901273eec076b25594a4e1cdadd50c987f4f6d64e sqlite-autoconf-3540100.tar.gz "$src"
zlib=$WORK/zlib
unpack https://github.com/madler/zlib/releases/download/v1.3.2/zlib-1.3.2.tar.gz bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16 zlib-1.3.2.tar.gz "$zlib"
(cd "$zlib" && CC="$WASI_CC" AR="$WASI_AR" RANLIB="$WASI_RANLIB" CFLAGS="$WASI_CFLAGS" ./configure --static > configure.log 2>&1 && make -j"$(nproc)" libz.a > make.log 2>&1) || { tail -30 "$zlib/configure.log" "$zlib/make.log"; exit 1; }
# The shell's options of sqlite-autoconf's configure (SHELL_OPT, OPT_FEATURE_FLAGS), FTS5, one thread.
opts="-DSQLITE_DQS=0 -DSQLITE_ENABLE_BYTECODE_VTAB -DSQLITE_ENABLE_DBPAGE_VTAB -DSQLITE_ENABLE_DBSTAT_VTAB -DSQLITE_ENABLE_EXPLAIN_COMMENTS -DSQLITE_ENABLE_FTS4 -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_MATH_FUNCTIONS -DSQLITE_ENABLE_OFFSET_SQL_FUNC -DSQLITE_ENABLE_PERCENTILE -DSQLITE_ENABLE_RTREE -DSQLITE_ENABLE_STMTVTAB -DSQLITE_ENABLE_UNKNOWN_SQL_FUNCTION -DSQLITE_HAVE_ZLIB=1 -DSQLITE_STRICT_SUBTYPE=1 -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION"
# Its dot-file lock in the form of webpod's host processes' locks, where the runner names its owner (lock-owner.c).
$WASI_CC $WASI_CFLAGS -I"$src" -I"$zlib" $opts -DSQLITE_EXTRA_INIT=sqlite3_wp_lock_init "$src/shell.c" "$src/sqlite3.c" "$TOOLS/sqlite/lock-owner.c" "$CRT_CWD" "$zlib/libz.a" "$WEBPOD_POSIX" $WASI_LIBS -o "$PKG/bin/sqlite3.wasm"
mkdir -p "$PKG/licenses"
# SQLite is in the public domain: its blessing, the head of sqlite3.c.
sed -n '/^\*\* The author disclaims copyright/,/^\*\*\*\*\*\*/{p;/^\*\*\*\*\*\*/q}' "$src/sqlite3.c" > "$PKG/licenses/SQLITE-BLESSING"
cp "$zlib/LICENSE" "$PKG/licenses/zlib-LICENSE"
# The package's complete source: what this fetched (common/toolchain.sh).
source_offer
if [ -n "$NATIVE" ]; then
  nzlib=$WORK/zlib-native
  unpack https://github.com/madler/zlib/releases/download/v1.3.2/zlib-1.3.2.tar.gz bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16 zlib-1.3.2.tar.gz "$nzlib"
  (cd "$nzlib" && ./configure --static > configure.log 2>&1 && make -j"$(nproc)" libz.a > make.log 2>&1) || exit 1
  cc -O2 -I"$src" -I"$nzlib" $opts "$src/shell.c" "$src/sqlite3.c" "$nzlib/libz.a" -lm -o "$NATIVE/sqlite3"
fi
