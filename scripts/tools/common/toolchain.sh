# Sourced by scripts/tools/build.sh: the pinned toolchains, fetched once into $TOOLS_CACHE and checked at every
# use, and the helpers the tools' build.sh use.

WASI_SDK_TAG=wasi-sdk-34
WASI_SDK_VERSION=34.0
# The release page's sha256 of wasi-sdk-<version>-<arch>-linux.tar.gz.
WASI_SDK_SHA256_x86_64=b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4
WASI_SDK_SHA256_arm64=f7e243dff54d60bcc576e94d6166b69f410f2500ae4a9ceef34315be10e77971
# The Rust tools' compiler (rustup's; the target is added).
RUST_TOOLCHAIN=1.100.1
# wasmtime, for builds that run their own wasm while they build (CPython's), the release page's sha256.
WASMTIME_VERSION=51.0.0
WASMTIME_SHA256_x86_64=a18020674fac4107f329bc9ed720ea9c88e4b30a61e8a527787bcce051123d32
WASMTIME_SHA256_aarch64=a263f34aefad1b24ba4d9ca635ddfea415f4acfe3f3f1bb6d4525c34fc6a7397
export WASI_SDK_VERSION RUST_TOOLCHAIN WASMTIME_VERSION

TOOLS_CACHE=${TOOLS_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/webpod-tools}
mkdir -p "$TOOLS_CACHE"

die() { echo "$*" >&2; exit 1; }

# fetch <url> <sha256> <name>: the file, downloaded once into $TOOLS_CACHE as <name>; its path on stdout. What a tool's
# build.sh fetches is its source's (SOURCES_LOG: source_offer), the toolchains' not.
fetch() {
  f=$TOOLS_CACHE/$3
  [ -f "$f" ] || { curl -fsSL --retry 3 -o "$f.part" "$1" && mv "$f.part" "$f"; } || die "$1: download failed"
  echo "$2 $f" | sha256sum -c --quiet - >/dev/null 2>&1 || { rm -f "$f"; die "$3: not the sha256 expected ($2)"; }
  [ -z "${SOURCES_LOG:-}" ] || echo "$3" >> "$SOURCES_LOG"
  echo "$f"
}

# unpack <url> <sha256> <name> <dir>: a tarball's top directory as <dir> (made again).
unpack() {
  t=$(fetch "$1" "$2" "$3")
  rm -rf "$4" && mkdir -p "$4" && tar -xf "$t" -C "$4" --strip-components=1
}

# fetch_git <repository> <tag> <commit> <dir>: the tag's tree, which must be that commit (in the source: its git
# archive, <repository's name>-<tag>.tar.gz).
fetch_git() {
  rm -rf "$4"
  git -c advice.detachedHead=false clone -q --depth 1 --branch "$2" "$1" "$4" || die "$1: no tag $2"
  [ "$(git -C "$4" rev-parse HEAD)" = "$3" ] || die "$1: $2 is $(git -C "$4" rev-parse HEAD), not $3"
  [ -z "${SOURCES_LOG:-}" ] || echo "git $4 $(basename "$1".git)-$2" >> "$SOURCES_LOG"
}

# source_offer [<file>...]: where a tool's build.sh says what its package's complete source has (before --native's
# part): the files of $TOOLS_CACHE named, else every one it fetched so far (fetch, unpack, fetch_git's tag). After its
# package (build.sh), source_tar makes <out>/sources/webpodjs-tool-<name>-<version>-source.tar of them (upstream/, as
# fetched, sha256-checked; a git tag as its git archive), the recipe (scripts/tools' build.sh, README.md, common/ and
# the tool's directory) and the package's SOURCES.md: what the tool sources repository has in <name>/<version>/
# (webpod.source). Rebuild: TOOLS_CACHE=<its upstream/> scripts/tools/build.sh <name> <out>. No file of it may be over
# 100 MiB (GitHub's limit for a file of a repository): an upstream file that is (php's WordPress Playground tarball)
# is there in parts of 95 MiB, <file>.part-00, -01,..., with <file>.sha256 (cat <file>.part-* > <file>).
source_offer() {
  if [ $# -gt 0 ]; then printf '%s\n' "$@"; else cat "$SOURCES_LOG"; fi | awk '!seen[$0]++' > "$WORK/.source-offer"
  SOURCES_LOG=
}
source_tar() {
  [ -f "$WORK/.source-offer" ] || die "$tool: its build.sh does not call source_offer"
  v=$(node -p "const t = require(process.argv[1]); t.version + '-wp.' + t.revision" "$TOOLS/$tool/tool.json")
  n=webpodjs-tool-$tool-$v-source
  rm -rf "${WORK:?}/$n" && mkdir -p "$WORK/$n/upstream" "$WORK/$n/scripts/tools" "$OUT/sources"
  while read -r f; do
    case $f in
      "git "*) d=${f#git }; a=${d##* }; d=${d% *}; git -C "$d" archive --format=tar.gz --prefix="$a/" -o "$WORK/$n/upstream/$a.tar.gz" HEAD;;
      *) cp "$TOOLS_CACHE/$f" "$WORK/$n/upstream/";;
    esac
  done < "$WORK/.source-offer"
  for f in $(cd "$WORK/$n/upstream" && find. -maxdepth 1 -type f -size +104857600c | sed 's|^\./||' | LC_ALL=C sort); do
    (cd "$WORK/$n/upstream" && sha256sum "$f" > "$f.sha256" && split -b 99614720 -d -a 2 "$f" "$f.part-" && rm "$f")
  done
  cp "$TOOLS/build.sh" "$TOOLS/README.md" "$WORK/$n/scripts/tools/"
  cp -R "$TOOLS/common" "$TOOLS/$tool" "$WORK/$n/scripts/tools/"
  cp "$PKG/SOURCES.md" "$WORK/$n/"
  big=$(cd "$WORK" && find "$n" -type f -size +104857600c -printf '%p (%s bytes)\n')
  [ -z "$big" ] || die "$tool: files of its source over 100 MiB (GitHub's limit): $big"
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$WORK" -cf "$OUT/sources/$n.tar" "$n"
}

# The wasi-sdk (WASI_SDK) and the C compiler for wasm32-wasip1 (WASI_CC: clang with its sysroot), with the flags every C
# build takes (WASI_CFLAGS: wasi-libc's emulations most programs need; paths of the build tree out of the output).
setup_wasi_sdk() {
  case $(uname -m) in x86_64) a=x86_64 s=$WASI_SDK_SHA256_x86_64;; aarch64 | arm64) a=arm64 s=$WASI_SDK_SHA256_arm64;; *) die "no wasi-sdk for $(uname -m)";; esac
  WASI_SDK=$TOOLS_CACHE/wasi-sdk-$WASI_SDK_VERSION-$a-linux
  if [ ! -x "$WASI_SDK/bin/clang" ]; then
    unpack "https://github.com/WebAssembly/wasi-sdk/releases/download/$WASI_SDK_TAG/wasi-sdk-$WASI_SDK_VERSION-$a-linux.tar.gz" "$s" "wasi-sdk-$WASI_SDK_VERSION-$a-linux.tar.gz" "$WASI_SDK.part"
    rm -rf "$WASI_SDK" && mv "$WASI_SDK.part" "$WASI_SDK"
  fi
  WASI_CC="$WASI_SDK/bin/clang --target=wasm32-wasip1 --sysroot=$WASI_SDK/share/wasi-sysroot"
  WASI_AR=$WASI_SDK/bin/llvm-ar
  WASI_RANLIB=$WASI_SDK/bin/llvm-ranlib
  WASI_CFLAGS="-O2 -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_GETPID -ffile-prefix-map=$WORK=/build"
  WASI_LIBS="-lwasi-emulated-signal -lwasi-emulated-process-clocks -lwasi-emulated-getpid"
  export WASI_SDK WASI_CC WASI_AR WASI_RANLIB WASI_CFLAGS WASI_LIBS
  # The threads variant, for a program with threads (docs/design/wasix-lite.md §2.4): WASI_CC_THREADS, clang for
  # wasm32-wasip1-threads with -pthread (atomics, bulk memory, _REENTRANT: wasi-libc's threads build, pthread on
  # wasi-threads' import wasi.thread-spawn and export wasi_thread_start, errno a thread's), and WASI_THREADS_LDFLAGS: the
  # memory shared, imported (each thread is an instance on it; one of the module's own would be each instance's) and
  # exported, with the maximum a shared memory needs (1 GiB: a program that needs more gives its own -Wl,--max-memory
  # after these). The same WASI_CFLAGS and WASI_LIBS; its objects are not the single-threaded ones (setup_common_threads).
  WASI_CC_THREADS="$WASI_SDK/bin/clang --target=wasm32-wasip1-threads --sysroot=$WASI_SDK/share/wasi-sysroot -pthread"
  WASI_THREADS_LDFLAGS="-Wl,--import-memory,--export-memory,--shared-memory,--max-memory=1073741824"
  export WASI_CC_THREADS WASI_THREADS_LDFLAGS
}

# What every program links (common/): CRT_CWD, the object that changes to $PWD at start (WASI p1 has no working
# directory: wasi-libc starts in "/", and the runner gives the process's as PWD), and WEBPOD_POSIX, the library of what
# wasi-libc lacks (answers of a system that cannot do it).
setup_common() {
  mkdir -p "$WORK/common"
  $WASI_CC $WASI_CFLAGS -c "$TOOLS/common/crt-cwd.c" -o "$WORK/common/crt-cwd.o"
  $WASI_CC $WASI_CFLAGS -c "$TOOLS/common/webpod-posix.c" -o "$WORK/common/webpod-posix.o"
  $WASI_CC $WASI_CFLAGS -c "$TOOLS/common/webpod-posix-ext.c" -o "$WORK/common/webpod-posix-ext.o"
  $WASI_CC $WASI_CFLAGS -c "$TOOLS/common/webpod-posix-sig.c" -o "$WORK/common/webpod-posix-sig.o"
  rm -f "$WORK/common/libwebpod-posix.a" && $WASI_AR rcs "$WORK/common/libwebpod-posix.a" "$WORK/common/webpod-posix.o" "$WORK/common/webpod-posix-ext.o" "$WORK/common/webpod-posix-sig.o"
  CRT_CWD=$WORK/common/crt-cwd.o
  WEBPOD_POSIX=$WORK/common/libwebpod-posix.a
  # For a program that calls more of it than system(): its declarations (common/include: webpod-posix.h, pwd.h, grp.h,
  # sys/wait.h), which wasi-libc's headers leave out.
  WEBPOD_POSIX_CFLAGS="-I$TOOLS/common/include -include $TOOLS/common/include/webpod-posix.h"
  # WEBPOD_WASIX: for a program of wasix-lite (docs/design/wasix-lite.md), what WASI preview 1 lacks and wasix_32v1's
  # subset has (webpod-wasix-*.c: file descriptors, poll, the process, signals, processes, sleeping, sockets, the
  # resolver, mode bits, mmap), in place of wasi-libc's failing answers and webpod-posix's (webpod-posix-sig.c). Its programs are
  # compiled with WEBPOD_WASIX_CFLAGS (common/wasix-include, before the sysroot's headers and webpod-posix's) and linked
  # with WEBPOD_WASIX_LIBS before WEBPOD_POSIX and WASI_LIBS (the first archive with a symbol is the one it comes from).
  WEBPOD_WASIX_CFLAGS="-I$TOOLS/common/wasix-include"
  for f in fd poll proc signal spawn time sock netdb stat mman; do
    $WASI_CC $WASI_CFLAGS $WEBPOD_WASIX_CFLAGS -c "$TOOLS/common/webpod-wasix-$f.c" -o "$WORK/common/webpod-wasix-$f.o"
  done
  rm -f "$WORK/common/libwebpod-wasix.a" && $WASI_AR rcs "$WORK/common/libwebpod-wasix.a" "$WORK/common/webpod-wasix-fd.o" "$WORK/common/webpod-wasix-poll.o" "$WORK/common/webpod-wasix-proc.o" "$WORK/common/webpod-wasix-signal.o" "$WORK/common/webpod-wasix-spawn.o" "$WORK/common/webpod-wasix-time.o" "$WORK/common/webpod-wasix-sock.o" "$WORK/common/webpod-wasix-netdb.o" "$WORK/common/webpod-wasix-stat.o" "$WORK/common/webpod-wasix-mman.o"
  WEBPOD_WASIX=$WORK/common/libwebpod-wasix.a
  WEBPOD_WASIX_LIBS="-Wl,--wrap=chdir $WEBPOD_WASIX"
  export CRT_CWD WEBPOD_POSIX WEBPOD_POSIX_CFLAGS WEBPOD_WASIX WEBPOD_WASIX_CFLAGS WEBPOD_WASIX_LIBS
}

# After setup_common, for a program with threads (WASI_CC_THREADS, linked with WASI_THREADS_LDFLAGS): the same objects
# built for it (a shared memory takes no object without atomics), CRT_CWD_THREADS, WEBPOD_POSIX_THREADS and
# WEBPOD_WASIX_THREADS, whose state is the process's under locks and a thread's where POSIX has it so (the signal mask,
# h_errno; _REENTRANT in webpod-wasix-*.c), with webpod-wasix-thread.c: a new thread starts with its creator's signal
# mask, through WEBPOD_WASIX_THREADS_LIBS' -Wl,--wrap=pthread_create. The same flags (WEBPOD_POSIX_CFLAGS,
# WEBPOD_WASIX_CFLAGS) and order.
setup_common_threads() {
  t=$WORK/common-threads
  mkdir -p "$t"
  $WASI_CC_THREADS $WASI_CFLAGS -c "$TOOLS/common/crt-cwd.c" -o "$t/crt-cwd.o"
  for f in posix posix-ext posix-sig; do $WASI_CC_THREADS $WASI_CFLAGS -c "$TOOLS/common/webpod-$f.c" -o "$t/webpod-$f.o"; done
  rm -f "$t/libwebpod-posix.a" && $WASI_AR rcs "$t/libwebpod-posix.a" "$t/webpod-posix.o" "$t/webpod-posix-ext.o" "$t/webpod-posix-sig.o"
  for f in fd poll proc signal spawn time sock netdb stat mman thread; do
    $WASI_CC_THREADS $WASI_CFLAGS $WEBPOD_WASIX_CFLAGS -c "$TOOLS/common/webpod-wasix-$f.c" -o "$t/webpod-wasix-$f.o"
  done
  rm -f "$t/libwebpod-wasix.a" && $WASI_AR rcs "$t/libwebpod-wasix.a" "$t/webpod-wasix-fd.o" "$t/webpod-wasix-poll.o" "$t/webpod-wasix-proc.o" "$t/webpod-wasix-signal.o" "$t/webpod-wasix-spawn.o" "$t/webpod-wasix-time.o" "$t/webpod-wasix-sock.o" "$t/webpod-wasix-netdb.o" "$t/webpod-wasix-stat.o" "$t/webpod-wasix-mman.o" "$t/webpod-wasix-thread.o"
  CRT_CWD_THREADS=$t/crt-cwd.o
  WEBPOD_POSIX_THREADS=$t/libwebpod-posix.a
  WEBPOD_WASIX_THREADS=$t/libwebpod-wasix.a
  WEBPOD_WASIX_THREADS_LIBS="-Wl,--wrap=chdir -Wl,--wrap=pthread_create $WEBPOD_WASIX_THREADS"
  export CRT_CWD_THREADS WEBPOD_POSIX_THREADS WEBPOD_WASIX_THREADS WEBPOD_WASIX_THREADS_LIBS
}

# Rust: rustup's RUST_TOOLCHAIN with wasm32-wasip1 (CARGO: its cargo), the C compiler of crates' C parts (cc's
# variables for the target), and RUSTFLAGS for the target: the crt linked, symbols stripped, paths of the build tree
# and of cargo's registry out of the output.
setup_rust() {
  rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal --target wasm32-wasip1 >/dev/null 2>&1 || rustup target add wasm32-wasip1 --toolchain "$RUST_TOOLCHAIN" >/dev/null || die "no Rust $RUST_TOOLCHAIN with wasm32-wasip1"
  CARGO="cargo +$RUST_TOOLCHAIN"
  CC_wasm32_wasip1=$WASI_SDK/bin/clang
  AR_wasm32_wasip1=$WASI_AR
  CFLAGS_wasm32_wasip1="--sysroot=$WASI_SDK/share/wasi-sysroot -ffile-prefix-map=$WORK=/build"
  CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS="-C link-arg=$CRT_CWD -C strip=symbols --remap-path-prefix=$WORK=/build --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
  export CARGO CC_wasm32_wasip1 AR_wasm32_wasip1 CFLAGS_wasm32_wasip1 CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS
}

# wasmtime on PATH (WASMTIME: its path).
setup_wasmtime() {
  case $(uname -m) in x86_64) a=x86_64 s=$WASMTIME_SHA256_x86_64;; aarch64 | arm64) a=aarch64 s=$WASMTIME_SHA256_aarch64;; *) die "no wasmtime for $(uname -m)";; esac
  d=$TOOLS_CACHE/wasmtime-v$WASMTIME_VERSION-$a-linux
  if [ ! -x "$d/wasmtime" ]; then
    # (a toolchain: not the source's)
    l=${SOURCES_LOG:-} && SOURCES_LOG=
    unpack "https://github.com/bytecodealliance/wasmtime/releases/download/v$WASMTIME_VERSION/wasmtime-v$WASMTIME_VERSION-$a-linux.tar.xz" "$s" "wasmtime-v$WASMTIME_VERSION-$a-linux.tar.xz" "$d.part"
    SOURCES_LOG=$l
    rm -rf "$d" && mv "$d.part" "$d"
  fi
  WASMTIME=$d/wasmtime
  PATH=$d:$PATH
  export WASMTIME PATH
}
