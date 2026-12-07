# curl (scripts/tools/build.sh curl <out>): the release tarball with OpenSSL 3.5 (TLS) and zlib, for wasm32-wasip1 with
# the crt, webpod-posix and libwebpod-wasix (wasix-lite's sockets, resolver, poll, signals: docs/design/wasix-lite.md),
# a program of abi "wasix-lite". wasi.patch: hostip.c's setjmp.h only with sigsetjmp (wasi-libc's errors without
# WebAssembly's exception handling). The protocols and options of curl's configure below; no threads (a synchronous
# resolver), no HTTP/2, IDN, PSL, brotli, zstd, SSH or LDAP.
src=$WORK/curl
unpack https://curl.se/download/curl-8.23.0.tar.gz e3de77cfa6367083c776a26647fc9f633b538c06c3baa73d931a252ac8f72b49 curl-8.23.0.tar.gz "$src"
ossl=$WORK/openssl
unpack https://github.com/openssl/openssl/releases/download/openssl-3.5.10/openssl-3.5.10.tar.gz 809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03 openssl-3.5.10.tar.gz "$ossl"
zlib=$WORK/zlib
unpack https://github.com/madler/zlib/releases/download/v1.3.2/zlib-1.3.2.tar.gz bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16 zlib-1.3.2.tar.gz "$zlib"
here=$TOOLS/curl
(cd "$zlib" && CC="$WASI_CC" AR="$WASI_AR" RANLIB="$WASI_RANLIB" CFLAGS="$WASI_CFLAGS" ./configure --static > configure.log 2>&1 && make -j"$(nproc)" libz.a > make.log 2>&1) || { tail -30 "$zlib/configure.log" "$zlib/make.log"; exit 1; }
# OpenSSL's libraries alone (its apps need syslog), without its sockets (curl's TLS reads and writes through curl's
# own BIO), threads, engines, loadable modules or assembly; its directory /etc/ssl as Alpine's (openssl.cnf, cert.pem).
# Its build information (OpenSSL_version's compiler flags and date) is fixed: the toolchain's paths are not in it.
osslopts="no-asm no-threads no-shared no-dso no-afalgeng no-engine no-async no-ui-console no-tests no-secure-memory no-ktls no-module no-docs no-sock --prefix=/usr --openssldir=/etc/ssl --libdir=lib"
(cd "$ossl" && CC="$WASI_SDK/bin/clang" AR="$WASI_AR" RANLIB="$WASI_RANLIB" ./Configure linux-generic32 $osslopts \
  CFLAGS="--target=wasm32-wasip1 --sysroot=$WASI_SDK/share/wasi-sysroot $WASI_CFLAGS -D_WASI_EMULATED_MMAN $WEBPOD_WASIX_CFLAGS" \
  LDFLAGS="--target=wasm32-wasip1 --sysroot=$WASI_SDK/share/wasi-sysroot" > configure.log 2>&1 &&
  SOURCE_DATE_EPOCH=0 perl util/mkbuildinf.pl "clang --target=wasm32-wasip1 (wasi-sdk $WASI_SDK_VERSION) -O2" linux-generic32 > crypto/buildinf.h &&
  make -j"$(nproc)" build_generated > generated.log 2>&1 && make -j"$(nproc)" libcrypto.a libssl.a > make.log 2>&1) || { tail -30 "$ossl/configure.log" "$ossl/make.log"; exit 1; }
mkdir -p "$WORK/ossl/lib" && cp -R "$ossl/include" "$WORK/ossl/" && cp "$ossl/libcrypto.a" "$ossl/libssl.a" "$WORK/ossl/lib/"
patch -s -d "$src" -p1 < "$here/wasi.patch"
# What both builds have and leave out (the native build, the tests' reference, is the same curl). The CA bundle and
# directory are Alpine's (the guest's), where host mode puts the pod's CA too (docs/design/wasix-lite.md §2.3).
features="--disable-shared --enable-static --with-ca-bundle=/etc/ssl/certs/ca-certificates.crt --with-ca-path=/etc/ssl/certs --disable-threaded-resolver --disable-ldap --disable-ldaps --disable-rtsp --disable-dict --disable-telnet --disable-tftp --disable-pop3 --disable-imap --disable-smb --disable-smtp --disable-gopher --disable-mqtt --disable-docs --without-libpsl --without-brotli --without-zstd --without-nghttp2 --without-libidn2 --without-libssh2"
# configure's checks with the declarations of wasix-include and common/include (pwd.h); webpod-posix.h, which declares
# what curl's checks declare their own way (sigaction, alarm), only for the build (geteuid). No setjmp.h (wasi-libc's
# errors without exception handling), no fchmod (wasi-libc's fails: there are no mode bits, and curl would drop the
# cookie jar, HSTS and alt-svc files it writes through a temporary file whose mode it copies).
(cd "$src" && CC="$WASI_CC" CFLAGS="$WASI_CFLAGS -D_WASI_EMULATED_MMAN" \
  CPPFLAGS="$WEBPOD_WASIX_CFLAGS -I$TOOLS/common/include -I$WORK/ossl/include -I$zlib" \
  LDFLAGS="-L$WORK/ossl/lib -L$zlib -Wl,-z,stack-size=1048576 -Wl,$CRT_CWD" \
  LIBS="$WEBPOD_WASIX_LIBS $WEBPOD_POSIX $WASI_LIBS -lwasi-emulated-mman" \
  ac_cv_header_setjmp_h=no ac_cv_func_fchmod=no ./configure --host=wasm32-unknown-wasi --with-openssl="$WORK/ossl" --with-zlib="$zlib" $features > configure.log 2>&1 &&
  make -j"$(nproc)" CFLAGS="$WASI_CFLAGS -D_WASI_EMULATED_MMAN -include $TOOLS/common/include/webpod-posix.h" > make.log 2>&1) || { tail -30 "$src/configure.log"; grep -A3 -E "error:" "$src/make.log" | head -40; exit 1; }
cp "$src/src/curl" "$PKG/bin/curl.wasm"
mkdir -p "$PKG/licenses"
cp "$src/COPYING" "$PKG/licenses/COPYING"
cp "$ossl/LICENSE.txt" "$PKG/licenses/openssl-LICENSE.txt"
cp "$zlib/LICENSE" "$PKG/licenses/zlib-LICENSE"
# The package's complete source: what this fetched, curl's, OpenSSL's and zlib's release tarballs (common/toolchain.sh).
source_offer
if [ -n "$NATIVE" ]; then
  nzlib=$WORK/zlib-native
  unpack https://github.com/madler/zlib/releases/download/v1.3.2/zlib-1.3.2.tar.gz bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16 zlib-1.3.2.tar.gz "$nzlib"
  (cd "$nzlib" && ./configure --static > configure.log 2>&1 && make -j"$(nproc)" libz.a > make.log 2>&1) || exit 1
  nossl=$WORK/openssl-native
  unpack https://github.com/openssl/openssl/releases/download/openssl-3.5.10/openssl-3.5.10.tar.gz 809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03 openssl-3.5.10.tar.gz "$nossl"
  (cd "$nossl" && ./Configure $osslopts > configure.log 2>&1 && make -j"$(nproc)" build_generated > generated.log 2>&1 && make -j"$(nproc)" libcrypto.a libssl.a > make.log 2>&1) || { tail -30 "$nossl/make.log"; exit 1; }
  mkdir -p "$WORK/ossl-native/lib" && cp -R "$nossl/include" "$WORK/ossl-native/" && cp "$nossl/libcrypto.a" "$nossl/libssl.a" "$WORK/ossl-native/lib/"
  nsrc=$WORK/curl-native
  unpack https://curl.se/download/curl-8.23.0.tar.gz e3de77cfa6367083c776a26647fc9f633b538c06c3baa73d931a252ac8f72b49 curl-8.23.0.tar.gz "$nsrc"
  (cd "$nsrc" && CPPFLAGS="-I$WORK/ossl-native/include -I$nzlib" LDFLAGS="-L$WORK/ossl-native/lib -L$nzlib" LIBS="-ldl -lpthread" \
./configure --with-openssl="$WORK/ossl-native" --with-zlib="$nzlib" $features > configure.log 2>&1 && make -j"$(nproc)" > make.log 2>&1) || { tail -30 "$nsrc/configure.log"; grep -A3 "error:" "$nsrc/make.log" | head -40; exit 1; }
  cp "$nsrc/src/curl" "$NATIVE/curl"
fi
