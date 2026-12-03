# git (scripts/tools/build.sh git <out>): the release tarball, with zlib, for wasm32-wasip1 with the crt, libwebpod-wasix
# (wasix-lite's pipes, dup2, signals, posix_spawn and waitpid; its headers, common/wasix-include), webpod-posix (with its
# declarations, common/include), compat.c (git's own: chmod without mode bits, name lookups that find nothing, no
# sockets) and wasi.patch (start_command on posix_spawn, core.filemode, a checkout's files written over in place, no
# pager, no default editor). git's build options leave out what needs threads, mmap or Unix sockets (config.mak below).
src=$WORK/git
unpack https://www.kernel.org/pub/software/scm/git/git-2.56.1.tar.gz fd0c0495427dc9ac445fdced8e36bb5eb6f233a14da5db3c6dfd8dcfa7f85761 git-2.56.1.tar.gz "$src"
zlib=$WORK/zlib
unpack https://github.com/madler/zlib/releases/download/v1.3.2/zlib-1.3.2.tar.gz bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16 zlib-1.3.2.tar.gz "$zlib"
(cd "$zlib" && CC="$WASI_CC" AR="$WASI_AR" RANLIB="$WASI_RANLIB" CFLAGS="$WASI_CFLAGS"./configure --static > configure.log 2>&1 && make -j"$(nproc)" libz.a > make.log 2>&1) || { tail -30 "$zlib/configure.log" "$zlib/make.log"; exit 1; }
here=$TOOLS/git
patch -s -d "$src" -p1 < "$here/wasi.patch"
# (_GNU_SOURCE: the force-included declarations come before git's own feature macros)
gitcflags="$WASI_CFLAGS -D_GNU_SOURCE -D_WASI_EMULATED_MMAN $WEBPOD_WASIX_CFLAGS $WEBPOD_POSIX_CFLAGS -include $here/compat.h -I$here/include"
$WASI_CC $gitcflags -c "$here/compat.c" -o "$WORK/git-compat.o"

# What both builds leave out (the wasm cannot have them; the native build, the tests' reference, is the same git):
# curl and expat, OpenSSL, Perl, Python and Tcl/Tk commands, translations (gettext), iconv and Rust. The wasm's http(s)
# remotes are lib/remote-http.cjs (a node program, libexec/git-core's git-remote-http and -https); the native build has
# git's own, on a curl of http alone (below), what the tests compare it with.
# RUNTIME_PREFIX: git finds its templates (share/git-core/templates) and exec path from where it is, the wasm from
# argv[0] (the manifest's argv0 is ${pkg}/bin/git), the native build from /proc/self/exe; the system config stays
# /etc/gitconfig (the manifest sets GIT_CONFIG_NOSYSTEM).
features="NO_OPENSSL=1 NO_CURL=1 NO_EXPAT=1 NO_PERL=1 NO_PYTHON=1 NO_TCLTK=1 NO_GETTEXT=1 NO_ICONV=1 NO_RUST=1 RUNTIME_PREFIX=YesPlease prefix=/usr sysconfdir=/etc"
# What WASI p1 lacks and wasix-lite's processes do not give (docs/design/wasix-lite.md): threads, mmap (git reads
# instead), Unix sockets (no credential cache or fsmonitor daemon), /dev/tty prompts, IPv6 lookups (getaddrinfo),
# nanosecond times, POSIX regex (git's compat/regex).
cat > "$src/config.mak" <<EOF
CC = $WASI_CC
AR = $WASI_AR
CFLAGS = $gitcflags -I$zlib
LDFLAGS = -Wl,$CRT_CWD -L$zlib -Wl,-z,stack-size=8388608
EXTLIBS = $WORK/git-compat.o $WEBPOD_WASIX_LIBS $WEBPOD_POSIX $WASI_LIBS
NO_PTHREADS = YesPlease
NO_MMAP = YesPlease
NO_UNIX_SOCKETS = YesPlease
NO_IPV6 = YesPlease
NO_REGEX = YesPlease
NO_SETITIMER = YesPlease
NO_INITGROUPS = YesPlease
NO_SYS_SELECT_H = YesPlease
NO_NSEC = YesPlease
NO_POSIX_GOODIES = UnfortunatelyYes
NO_STRLCPY = YesPlease
HAVE_GETDELIM = YesPlease
HAVE_CLOCK_GETTIME = YesPlease
HAVE_CLOCK_MONOTONIC = YesPlease
CSPRNG_METHOD = arc4random
HAVE_PATHS_H =
EOF
# (config.mak.uname picks its platform before config.mak is read: the uname values on the command line)
make -C "$src" -j"$(nproc)" uname_S=WASI uname_M=wasm32 uname_O=WASI uname_R=p1 uname_V=1 $features git > "$src/make.log" 2>&1 || { grep -A3 -E "error:" "$src/make.log" | head -60; exit 1; }
# (executable: git's own commands are children of this module, run-command.c's start_command on WASI)
cp "$src/git" "$PKG/bin/git.wasm" && chmod 755 "$PKG/bin/git.wasm"
# The exec path's programs, node scripts (libexec/git-core): git-remote-http and git-remote-https, which git runs for an
# http:// or https:// URL (lib/remote-http.cjs: the remote helper protocol over node's http and https, remote-curl's
# work), and git-upload-pack, git-receive-pack and git-upload-archive, which a local or ssh remote runs by name
# (lib/git-command.cjs: this package's git upload-pack, receive-pack, upload-archive).
mkdir -p "$PKG/lib" "$PKG/libexec/git-core"
cp "$here/remote-http.cjs" "$here/git-command.cjs" "$PKG/lib/"
for s in http https; do
  printf '#!/usr/bin/env node\n// git-remote-%s: git'"'"'s remote helper for %s:// URLs (lib/remote-http.cjs)\nrequire("../../lib/remote-http.cjs");\n' "$s" "$s" > "$PKG/libexec/git-core/git-remote-$s"
done
for c in upload-pack receive-pack upload-archive; do
  printf '#!/usr/bin/env node\n// git-%s: this package'"'"'s git %s (lib/git-command.cjs)\nrequire("../../lib/git-command.cjs")("%s");\n' "$c" "$c" "$c" > "$PKG/libexec/git-core/git-$c"
done
chmod 755 "$PKG"/libexec/git-core/*
make -C "$src/templates" $features template_instdir="$PKG/share/git-core/templates" install > "$src/templates.log" 2>&1 || { cat "$src/templates.log"; exit 1; }
mkdir -p "$PKG/licenses"
cp "$src/COPYING" "$PKG/licenses/COPYING"
cp "$src/LGPL-2.1" "$PKG/licenses/LGPL-2.1"
cp "$src/reftable/LICENSE" "$PKG/licenses/reftable-LICENSE"
cp "$src/sha1dc/LICENSE.txt" "$PKG/licenses/sha1dc-LICENSE"
# (xdiff's histogram diff is JGit's, under the Eclipse Distribution License: BSD-3-Clause, its notice the file's head)
sed -n '1,/^ \*\//p' "$src/xdiff/xhistogram.c" > "$PKG/licenses/xhistogram-LICENSE"
cp "$zlib/LICENSE" "$PKG/licenses/zlib-LICENSE"
# The package's complete source (GPL-2.0: scripts/tools/README.md, "GPL software"): what this fetched, git's and
# zlib's release tarballs (common/toolchain.sh).
source_offer
if [ -n "$NATIVE" ]; then
  nzlib=$WORK/zlib-native
  unpack https://github.com/madler/zlib/releases/download/v1.3.2/zlib-1.3.2.tar.gz bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16 zlib-1.3.2.tar.gz "$nzlib"
  (cd "$nzlib" &&./configure --static > configure.log 2>&1 && make -j"$(nproc)" libz.a > make.log 2>&1) || exit 1
  # curl for git's git-remote-http: http only (the tests' server is on 127.0.0.1), static, nothing else it can leave out
  ncurl=$WORK/curl-native
  unpack https://curl.se/download/curl-8.23.0.tar.gz e3de77cfa6367083c776a26647fc9f633b538c06c3baa73d931a252ac8f72b49 curl-8.23.0.tar.gz "$ncurl"
  (cd "$ncurl" &&./configure --prefix="$ncurl/inst" --disable-shared --enable-static --without-ssl --without-zlib --without-brotli --without-zstd --without-libpsl --without-nghttp2 --without-libidn2 --without-librtmp --without-libssh2 --disable-ldap --disable-ldaps --disable-rtsp --disable-dict --disable-telnet --disable-tftp --disable-pop3 --disable-imap --disable-smb --disable-smtp --disable-gopher --disable-mqtt --disable-ftp --disable-file --disable-manual --disable-docs --disable-ntlm > configure.log 2>&1 && make -j"$(nproc)" > make.log 2>&1 && make install > install.log 2>&1) || { tail -30 "$ncurl/configure.log" "$ncurl/make.log"; exit 1; }
  nsrc=$WORK/git-native
  unpack https://www.kernel.org/pub/software/scm/git/git-2.56.1.tar.gz fd0c0495427dc9ac445fdced8e36bb5eb6f233a14da5db3c6dfd8dcfa7f85761 git-2.56.1.tar.gz "$nsrc"
  nfeatures="$(echo "$features" | sed 's/NO_CURL=1 //') CURLDIR=$ncurl/inst CURL_CONFIG=$ncurl/inst/bin/curl-config"
  make -C "$nsrc" -j"$(nproc)" $nfeatures CFLAGS="-O2 -I$nzlib" LDFLAGS="-L$nzlib" git git-remote-http > "$nsrc/make.log" 2>&1 || { grep -A3 "error:" "$nsrc/make.log" | head -40; exit 1; }
  mkdir -p "$NATIVE/bin" "$NATIVE/libexec/git-core"
  cp "$nsrc/git" "$NATIVE/bin/git"
  cp "$nsrc/git-remote-http" "$NATIVE/libexec/git-core/git-remote-http"
  ln -s git-remote-http "$NATIVE/libexec/git-core/git-remote-https"
  make -C "$nsrc/templates" $features template_instdir="$NATIVE/share/git-core/templates" install > "$nsrc/templates.log" 2>&1 || exit 1
  # (the tests run native/<command>, git finds its prefix through the link; its own commands, git in its exec path)
  ln -s bin/git "$NATIVE/git"
  ln -s../../bin/git "$NATIVE/libexec/git-core/git"
fi
