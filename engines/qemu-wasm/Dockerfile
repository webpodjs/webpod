# syntax = docker/dockerfile:1.5
#
# Builds qemu-system-x86_64 for the browser (emscripten, TCG Wasm JIT, MTTCG) from ktock/qemu-wasm,
# and packs it with the guest kernel/initramfs. Use ./build.sh, which wires the build contexts.
#
# Build contexts:
#   guest     directory with bzImage and initramfs.cpio.gz (from guest/Dockerfile)
#   extra-ca  optional directory with *.crt files to trust during the build (TLS-intercepting
#             proxies); empty by default
#
# The dependency stages are derived from ktock/qemu-wasm's Dockerfile (GPL-2.0).

ARG EMSDK_VERSION=3.1.50
ARG ZLIB_VERSION=1.3.1
ARG GLIB_MINOR_VERSION=2.75
ARG GLIB_VERSION=${GLIB_MINOR_VERSION}.0
ARG PIXMAN_VERSION=0.42.2
ARG FFI_VERSION=adbcf2b247696dde2667ab552cb93e0c79455c84
ARG QEMU_WASM_REPO=https://github.com/ktock/qemu-wasm
ARG QEMU_WASM_COMMIT=0ef7b4e2814b231705d8371dd7997f5b72e70baf

FROM scratch AS extra-ca
FROM scratch AS guest

FROM emscripten/emsdk:${EMSDK_VERSION} AS build-base
COPY --from=extra-ca / /usr/local/share/ca-certificates/extra/
RUN update-ca-certificates
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    PIP_CERT=/etc/ssl/certs/ca-certificates.crt \
    NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt \
    GIT_SSL_CAINFO=/etc/ssl/certs/ca-certificates.crt
ENV TARGET=/build/target
ENV CFLAGS="-O2 -matomics -mbulk-memory -DNDEBUG -sWASM_BIGINT -DWASM_BIGINT -pthread -sMALLOC=mimalloc -sASYNCIFY=1"
ENV CXXFLAGS="$CFLAGS"
ENV LDFLAGS="-L$TARGET/lib -O2"
ENV CPATH="$TARGET/include"
ENV PKG_CONFIG_PATH="$TARGET/lib/pkgconfig"
ENV EM_PKG_CONFIG_PATH="$PKG_CONFIG_PATH"
ENV CHOST="wasm32-unknown-linux"
RUN apt-get update && apt-get install -y autoconf build-essential libglib2.0-dev libtool pkgconf ninja-build python3-pip
RUN pip3 install meson==1.5.0
RUN mkdir -p $TARGET
WORKDIR /build

FROM build-base AS zlib
ARG ZLIB_VERSION
RUN mkdir /zlib && curl -fLs https://zlib.net/fossils/zlib-$ZLIB_VERSION.tar.gz | tar xzC /zlib --strip-components=1
WORKDIR /zlib
RUN emconfigure ./configure --prefix=$TARGET --static && make -j"$(nproc)" install

FROM build-base AS libffi
ARG FFI_VERSION
RUN git clone https://github.com/libffi/libffi /libffi && cd /libffi && git checkout $FFI_VERSION
WORKDIR /libffi
RUN autoreconf -fiv
RUN emconfigure ./configure --host=$CHOST --prefix=$TARGET --enable-static --disable-shared \
      --disable-dependency-tracking --disable-builddir --disable-multi-os-directory \
      --disable-raw-api --disable-structs --disable-docs
RUN emmake make -j"$(nproc)" install SUBDIRS='include'

FROM build-base AS glib
ARG GLIB_VERSION
ARG GLIB_MINOR_VERSION
WORKDIR /stub
RUN printf '%s\n' '#include <netdb.h>' \
      'int res_query(const char *name, int class, int type, unsigned char *dest, int len)' \
      '{ h_errno = HOST_NOT_FOUND; return -1; }' > res_query.c && \
    emcc ${CFLAGS} -c res_query.c -fPIC -o libresolv.o && mkdir -p $TARGET/lib && ar rcs $TARGET/lib/libresolv.a libresolv.o
RUN mkdir /glib && curl -fLs https://download.gnome.org/sources/glib/${GLIB_MINOR_VERSION}/glib-$GLIB_VERSION.tar.xz | tar xJC /glib --strip-components=1
COPY --link --from=zlib /build/ /build/
COPY --link --from=libffi /build/ /build/
WORKDIR /glib
ENV CFLAGS="-Wno-error=incompatible-function-pointer-types -Wincompatible-function-pointer-types -O2 -matomics -mbulk-memory -DNDEBUG -pthread -sWASM_BIGINT -sMALLOC=mimalloc -sASYNCIFY=1"
ENV CXXFLAGS="$CFLAGS"
COPY emcc-meson-wrap.sh cross.meson /
RUN meson setup _build --prefix=$TARGET --cross-file=/cross.meson --default-library=static --buildtype=release \
      --force-fallback-for=pcre2,gvdb -Dselinux=disabled -Dxattr=false -Dlibmount=disabled -Dnls=disabled \
      -Dtests=false -Dglib_assert=false -Dglib_checks=false
RUN sed -i -E '/#define HAVE_(CLOSE_RANGE|EPOLL_CREATE|KQUEUE|POSIX_SPAWN|FALLOCATE) 1/d' _build/config.h
RUN meson install -C _build

FROM build-base AS pixman
ARG PIXMAN_VERSION
RUN git clone https://gitlab.freedesktop.org/pixman/pixman /pixman && cd /pixman && git checkout pixman-$PIXMAN_VERSION
WORKDIR /pixman
RUN NOCONFIGURE=y ./autogen.sh && emconfigure ./configure --prefix=$TARGET && emmake make -j"$(nproc)" install
RUN rm -f $TARGET/lib/libpixman-1.so*

FROM build-base AS qemu
ARG QEMU_WASM_REPO
ARG QEMU_WASM_COMMIT
COPY --link --from=zlib /build/ /build/
COPY --link --from=glib /build/ /build/
COPY --link --from=pixman /build/ /build/
RUN git init /qemu && cd /qemu && git remote add origin $QEMU_WASM_REPO && \
    git fetch --depth 1 origin $QEMU_WASM_COMMIT && git checkout FETCH_HEAD
COPY patches/ /patches/
COPY src/ /qemu/
RUN cd /qemu && for p in /patches/*.patch; do git apply "$p"; done
WORKDIR /build/qemu
# webpod additions to the upstream flags (kept apart from QEMU_CFLAGS):
# - webpod-pre.js: engine threads do not use Atomics.waitAsync (lost wake-ups in JavaScriptCore).
# - asyncify-remove.json (fiber build only): no Asyncify instrumentation for guest code translation (x86 decoder,
# TCG code generation), which is never on the stack when a coroutine (fiber) switches: smaller
# functions that JSC can fully optimise. Execution-side code (cpu_exec, helpers, softmmu,
# tcg_qemu_tb_exec) stays instrumented: MMIO from a vCPU can drain block devices and resume
# coroutines on that thread.
COPY webpod-pre.js webpod-lib.js asyncify-remove.json emsdk-futex-cap.patch emsdk-futex-gc.patch emsdk-proxy-throw.patch \
     emsdk-proxy-finish.patch /build/
# - emsdk-futex-cap.patch: emscripten_futex_wait sleeps at most 100 ms at a time (lost futex
# wake-ups on some kernels must not hang a thread); the pthread libc is rebuilt with it.
# - emsdk-futex-gc.patch: a futex wait that timed out calls webpod_futex_timed_out (webpod-lib.js,
# webpod-pre.js): JavaScriptCore can then end a garbage collection of the thread's heap.
# - emsdk-proxy-throw.patch: a JS exception in a call proxied to the engine Worker (a syscall)
# fails that call with EIO and is logged, instead of leaving the calling thread waiting forever.
# - emsdk-proxy-finish.patch (emscripten PR): a synchronous proxied call is signalled done
# before the mutex is released, not after: the caller's context (on its stack) is gone once it sees
# the call done, and the late signal hit freed memory (Out of bounds memory access in WebKit).
RUN cd /emsdk/upstream/emscripten && patch -p1 < /build/emsdk-futex-cap.patch && \
    patch -p1 < /build/emsdk-futex-gc.patch && \
    patch -p1 < /build/emsdk-proxy-throw.patch && \
    patch -p1 < /build/emsdk-proxy-finish.patch && \
    rm -f cache/sysroot/lib/wasm32-emscripten/libc-mt*.a
# - tb-regions.js: TB regions, a hot TB compiled together with the TBs it chains to into one wasm
# function (patches/0003-tb-regions.patch). TB_REGIONS is the default number of TBs per region
# (0 = one module per TB); WEBPOD_TB_REGIONS / boot.tbRegions override it at run time.
COPY tb-regions.js /build/
ARG TB_REGIONS=16
ENV WEBPOD_CFLAGS="-DWEBPOD_TB_REGIONS_DEFAULT=$TB_REGIONS"
ARG EXTRA_LDFLAGS=""
ENV WEBPOD_LDFLAGS="--pre-js=/build/webpod-pre.js --pre-js=/build/tb-regions.js --js-library=/build/webpod-lib.js $EXTRA_LDFLAGS"
ENV QEMU_CFLAGS="-O3 -Wno-error=unused-command-line-argument -matomics -mbulk-memory -DNDEBUG -DG_DISABLE_ASSERT -D_GNU_SOURCE -pthread -sPROXY_TO_PTHREAD=1 -sFORCE_FILESYSTEM -sALLOW_TABLE_GROWTH -sINITIAL_MEMORY=128MB -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4032MB -sWASM_BIGINT -sMALLOC=mimalloc -sEXPORT_ES6=1"
# - --disable-malloc-trim: the break never moves down, so memory taken from above it is still
# zero: guest RAM and the TCG buffer come from sbrk without a memset (util/mmap-alloc.c,
# tcg/region.c).
# - -Dc_thread_count: Workers created with the runtime (meson turns it into -sPTHREAD_POOL_SIZE,
# after --extra-ldflags, so a pool size given there is overridden). QEMU's other threads (one
# per ring device, vCPUs, coroutines, migration) get theirs on demand; each pooled Worker delays
# the first boot by about 15 ms.
# Coroutines: threads (default: one pthread per coroutine, src/util/coroutine-fiber.c and
# patches/0002; no Asyncify at all, wasm exception handling for setjmp/longjmp) or fiber
# (emscripten fibers on Asyncify, as in ktock/qemu-wasm; fallback).
ARG ENGINE_COROUTINES=threads
RUN if [ "$ENGINE_COROUTINES" = threads ]; then \
      co_cflags="-sSUPPORT_LONGJMP=wasm -DWEBPOD_COROUTINE_THREADS -DWEBPOD_NO_ASYNCIFY"; co_ldflags=""; \
      export CFLAGS="$(echo "$CFLAGS" | sed 's/-sASYNCIFY=1//')" CXXFLAGS="$(echo "$CXXFLAGS" | sed 's/-sASYNCIFY=1//')"; \
    else \
      co_cflags="-sASYNCIFY=1 -sASYNCIFY_IMPORTS=ffi_call_js"; \
      co_ldflags="-sASYNCIFY_REMOVE=@/build/asyncify-remove.json"; \
    fi && \
    emconfigure /qemu/configure --static --target-list=x86_64-softmmu --cpu=wasm32 --cross-prefix= \
      --without-default-features --enable-system --with-coroutine=fiber --enable-virtfs \
      --disable-malloc-trim -Dc_thread_count=4 \
      --extra-cflags="$QEMU_CFLAGS $co_cflags $WEBPOD_CFLAGS" --extra-cxxflags="$QEMU_CFLAGS $co_cflags $WEBPOD_CFLAGS" \
      --extra-ldflags="-sEXPORTED_RUNTIME_METHODS=getTempRet0,setTempRet0,addFunction,removeFunction,FS,HEAPU8,ENV,callMain $WEBPOD_LDFLAGS $co_ldflags"
RUN emmake make -j"$(nproc)" qemu-system-x86_64
RUN mkdir /out && cp qemu-system-x86_64 /out/qemu-system-x86_64.js && \
    cp qemu-system-x86_64.wasm qemu-system-x86_64.worker.js /out/ && \
    sed -i 's/qemu-system-x86_64\.worker\.js/qemu-system-x86_64.worker.js/' /out/qemu-system-x86_64.js && \
    mkdir /pack && cp /qemu/pc-bios/bios-256k.bin /qemu/pc-bios/kvmvapic.bin /qemu/pc-bios/linuxboot_dma.bin /qemu/pc-bios/pvh.bin \
      /qemu/pc-bios/qboot.rom /pack/

FROM qemu AS pack
# The firmware and option ROMs alone (romsData): what an incoming boot loads, which runs no kernel (qemu-args.js
# resumeOnly); then the whole guest package (data) with the kernel and initramfs.
RUN cd / && /emsdk/upstream/emscripten/tools/file_packager.py /out/webpod-guest-roms.data --preload /pack --js-output=/out/webpod-guest-roms-load.js
COPY --from=guest vmlinux initramfs.cpio /pack/
# lazyRamChunk: the lazy RAM state's chunk (src/system/webpod-ram.c's LAZY_CHUNK_SHIFT), which webpod-build snapshot
# gives a boot snapshot's RAM manifest.
RUN cd / && /emsdk/upstream/emscripten/tools/file_packager.py /out/webpod-guest.data --preload /pack --js-output=/out/webpod-guest-load.js && \
    printf '{\n  "js": "qemu-system-x86_64.js",\n  "wasm": "qemu-system-x86_64.wasm",\n  "worker": "qemu-system-x86_64.worker.js",\n  "data": "webpod-guest.data",\n  "dataLoader": "webpod-guest-load.js",\n  "romsData": "webpod-guest-roms.data",\n  "romsDataLoader": "webpod-guest-roms-load.js",\n  "qemuArgs": "qemu-args.js",\n  "features": ["lazy-ram"],\n  "lazyRamChunk": 65536\n}\n' > /out/engine-manifest.json && \
    ls -l /out

FROM scratch
COPY --from=pack /out/ /
COPY host/engine-worker.js host/qemu-args.js /
