# PHP (scripts/tools/build.sh php <out>): php-wasm's npm release for node (WordPress Playground's emscripten build of
# PHP 8.4, its asyncify variant only, without the intl and xdebug extensions) and the packages it imports, as they are
# but for what vendor.mjs changes (the variant, popen's exit codes), in lib/node_modules; Composer's phar; our php
# and composer commands (php-wasm.mjs).
# --native: the tests' other side, static-php-cli's build of PHP 8.4 for this machine, and Composer on it.
npm_pkg() { # npm_pkg <name> <version> <sha256>: the release tarball of <name>@<version>, unpacked into lib/node_modules/<name>
  base=$(basename "$1")
  d=$WORK/npm/$1
  unpack "https://registry.npmjs.org/$1/-/$base-$2.tgz" "$3" "$(echo "$1" | tr / -)-$2.tgz" "$d"
  # (as they are: not their source maps, types or tests)
  (cd "$d" && find . -type f ! -name '*.map' ! -name '*.d.ts' ! -name '*.d.cts' ! -path './test/*' | LC_ALL=C sort) | while read -r f; do
    mkdir -p "$PKG/lib/node_modules/$1/$(dirname "$f")" && cp "$d/$f" "$PKG/lib/node_modules/$1/$f"
  done
}
npm_pkg @php-wasm/node 3.1.67 5a43a2b000619f4339593bf1fe7543f13c57a6ad9bf3f3bcdd32c5ada6bfc01a
npm_pkg @php-wasm/universal 3.1.67 685dd33abbe94f91a7a88318e23338a9131c9f4a153fea769c3235e9a0be20f8
npm_pkg @php-wasm/util 3.1.67 6be6921cbe6bb2f8e7fe0b08f31cbe1af2e8a4a62cb5b5305270648dc4d7c31e
npm_pkg @php-wasm/logger 3.1.67 5504d179ff6b64c81daf5a4236c8679ce63d035c2a5dfd114dff6488f8856611
npm_pkg @php-wasm/stream-compression 3.1.67 e4550a9ced711274dbae8dad595863083a77f7e48f6efb8c630fffe072a3dd3b
npm_pkg @php-wasm/node-8-4 3.1.67 caee787fa7993d58737b7dc486cd5b6779ac1435d919e53077bda876437831f7
npm_pkg ws 8.21.0 d08b726b3aae3a0fed5218a0d9a4b2ac8d75d4ad453a9271db55fe38e94eb4cf
npm_pkg ini 4.1.2 f4177e3508b981ce89cc0d5ca1f16b68afec2d5751507ef9e4676aa899e5f946
npm_pkg wasm-feature-detect 1.8.0 38f4cfa553680956123a8c0e5a586d54087e932d65a9c649953a0b1b83026bbc
m=$PKG/lib/node_modules/@php-wasm
# One variant (asyncify: every node and browser runs it; JSPI needs a flag on the guest's node 22), one PHP version,
# without the intl extension (its ICU data is 38 MB) and xdebug.
rm -rf "$m/node-8-4/jspi" "$m/node-8-4/asyncify/extensions" "$m/node/shared"
node "$TOOLS/php/vendor.mjs" "$PKG/lib/node_modules"
composer=$(fetch https://getcomposer.org/download/2.11.3/composer.phar 04f8b003da4e3a2459056591fbfebd02b4dc3e5adeb158616b90cf55a65113ec composer-2.11.3.phar)
cp "$composer" "$PKG/lib/composer.phar"
cp "$TOOLS/php/php-wasm.mjs" "$TOOLS/php/php.mjs" "$TOOLS/php/composer.mjs" "$PKG/lib/"
# bin/php: PHP_BINARY (argv[0] of the CLI), what PHP's own children run as php (artisan serve's php -S), a node script
printf '#!/usr/bin/env node\nimport(require("node:url").pathToFileURL(require("node:path").join(__dirname, "../lib/php.mjs")).href);\n' > "$PKG/bin/php"
printf '#!/usr/bin/env node\nimport(require("node:url").pathToFileURL(require("node:path").join(__dirname, "../lib/composer.mjs")).href);\n' > "$PKG/bin/composer"
chmod 755 "$PKG/bin/php" "$PKG/bin/composer"
mkdir -p "$PKG/licenses"
cp "$m/node/LICENSE" "$PKG/licenses/php-wasm-LICENSE"
cp "$PKG/lib/node_modules/ws/LICENSE" "$PKG/licenses/ws-LICENSE"
cp "$PKG/lib/node_modules/ini/LICENSE" "$PKG/licenses/ini-LICENSE"
cp "$PKG/lib/node_modules/wasm-feature-detect/LICENSE" "$PKG/licenses/wasm-feature-detect-LICENSE"
cp "$(fetch https://raw.githubusercontent.com/composer/composer/2.11.3/LICENSE 7855ac293067aebe7e51afdd23b9dea54b8be24187dbecc9b9142581c37f596c composer-2.11.3-LICENSE)" "$PKG/licenses/Composer-LICENSE"
# PHP's own license, from its release tarball of the same version (which the source offer has too)
php_src=$WORK/php-src
unpack https://www.php.net/distributions/php-8.4.28.tar.gz deffc88c60fcfb99f683a9f6689e9c91cf41b7cba50bd5f01a232a98c27f2cd4 php-8.4.28.tar.gz "$php_src"
cp "$php_src/LICENSE" "$PKG/licenses/PHP-LICENSE"
# What PHP's source bundles under licenses of their own, compiled in too: the Zend Engine, TSRM, libbcmath and libmbfl
# (LGPL-2.1), timelib, lexbor, libmagic, libavifinfo, the JIT's IR, and PCRE2 (its licence the head of pcre2.h)
for f in Zend/LICENSE TSRM/LICENSE ext/bcmath/libbcmath/LICENSE ext/mbstring/libmbfl/LICENSE ext/date/lib/LICENSE.rst \
  ext/dom/lexbor/LICENSE ext/fileinfo/libmagic/LICENSE ext/standard/libavifinfo/LICENSE ext/opcache/jit/ir/LICENSE; do
  cp "$php_src/$f" "$PKG/licenses/PHP-$(dirname "$f" | tr / -)-$(basename "$f")"
done
sed -n '/^           Copyright/,/^\*\//p' "$php_src/ext/pcre/pcre2lib/pcre2.h" | sed '$d' > "$PKG/licenses/PHP-ext-pcre-pcre2lib-LICENCE"
# The libraries php-wasm compiles into its wasm: WordPress Playground v3.1.67's packages/php-wasm/compile, whose
# Dockerfiles built the archives (dist/, committed) that php/Dockerfile links, and imagick, which php/Dockerfile
# clones. Each at the version it was built from (SOURCES.md: how each was pinned), for the source offer and the
# license texts (licenses/<library>-<file>).
libs=
lib() { # lib <name> <url> <sha256> <file> <license file>...
  unpack "$2" "$3" "$4" "$WORK/libs/$1"
  n=$1 libs="$libs $4" && shift 4
  for l; do cp "$WORK/libs/$n/$l" "$PKG/licenses/$n-$(basename "$l")"; done
}
lib zlib https://www.zlib.net/fossils/zlib-1.2.13.tar.gz b3a24de97a8fdbc835b9833169501030b8977031bcb54b3b3ac13740f846ab30 zlib-1.2.13.tar.gz LICENSE
lib libzip https://libzip.org/download/libzip-1.9.2.tar.gz fd6a7f745de3d69cf5603edc9cb33d2890f0198e415255d0987a0cf10d824c6f libzip-1.9.2.tar.gz LICENSE
lib libpng https://download.sourceforge.net/libpng/libpng-1.6.39.tar.gz af4fb7f260f839919e5958e5ab01a275d4fe436d45442a36ee62f73e5beb75ba libpng-1.6.39.tar.gz LICENSE
lib libjpeg-turbo https://github.com/libjpeg-turbo/libjpeg-turbo/releases/download/3.0.3/libjpeg-turbo-3.0.3.tar.gz 343e789069fc7afbcdfe44dbba7dbbf45afa98a15150e079a38e60e44578865d libjpeg-turbo-3.0.3.tar.gz LICENSE.md README.ijg
lib libwebp https://codeload.github.com/webmproject/libwebp/tar.gz/845d5476a866141ba35ac133f856fa62f0b7445f 746aa87589ca248d7dd9755fd3aad5368a8e26531e5e85636da8399f13885e7a libwebp-845d5476a866141ba35ac133f856fa62f0b7445f.tar.gz COPYING PATENTS
lib libaom https://storage.googleapis.com/aom-releases/libaom-3.12.1.tar.gz 9e9775180dec7dfd61a79e00bda3809d43891aee6b2e331ff7f26986207ea22e libaom-3.12.1.tar.gz LICENSE PATENTS
lib libavif https://codeload.github.com/AOMediaCodec/libavif/tar.gz/refs/tags/v1.3.0 0a545e953cc049bf5bcf4ee467306a2f113a75110edf59e61248873101cd26c1 libavif-1.3.0.tar.gz LICENSE
lib libgd https://github.com/libgd/libgd/releases/download/gd-2.3.3/libgd-2.3.3.tar.gz dd3f1f0bb016edcc0b2d082e8229c822ad1d02223511997c80461481759b1ed2 libgd-2.3.3.tar.gz COPYING
lib libxml2 https://codeload.github.com/GNOME/libxml2/tar.gz/refs/tags/v2.9.10 3bdffb4d728e4dc135b3210bf2a2cebb76548b820a5617c68abb7b83654066dd libxml2-2.9.10.tar.gz Copyright
lib OpenSSL https://www.openssl.org/source/old/1.1.1/openssl-1.1.1t.tar.gz 8dee9b24bdb1dcbf0c3d1e9b02fb8f6bf22165e807f45adeb7c9677536859d3b openssl-1.1.1t.tar.gz LICENSE
lib SQLite https://sqlite.org/2025/sqlite-autoconf-3510000.tar.gz 42e26dfdd96aa2e6b1b1be5c88b0887f9959093f650d693cb02eb9c36d146ca5 sqlite-autoconf-3510000.tar.gz
lib libiconv https://ftp.gnu.org/pub/gnu/libiconv/libiconv-1.17.tar.gz 8f74213b56238c85a50a5329f77e06198771e70dd9a739779f4c02f65d971313 libiconv-1.17.tar.gz COPYING.LIB
lib Oniguruma https://codeload.github.com/kkos/oniguruma/tar.gz/c197d53ec6a25d7b068809130f046c006650d1a5 5e0f5e04d5c78b6a0a0cbc43a5c6928cb962626909ee80795d1d17dfd442162b oniguruma-c197d53ec6a25d7b068809130f046c006650d1a5.tar.gz COPYING
lib curl https://curl.se/download/curl-7.69.1.tar.gz 01ae0c123dee45b01bbaef94c0bc00ed2aec89cb2ee0fd598e0d302a6b5e0a98 curl-7.69.1.tar.gz COPYING
lib ImageMagick https://codeload.github.com/ImageMagick/ImageMagick/tar.gz/refs/tags/7.1.1-39 b2eb652d9221bdeb65772503891d8bfcfc36b3b1a2c9bb35b9d247a08965fd5d ImageMagick-7.1.1-39.tar.gz LICENSE NOTICE
lib imagick https://codeload.github.com/Imagick/imagick/tar.gz/55ed2e9fda264395636a2e27e51f31673f5566ab 81a24f34334cb620ea16ed563afdc3b61b60ab321f2d817dd0412a8f20ddedf6 imagick-55ed2e9fda264395636a2e27e51f31673f5566ab.tar.gz LICENSE
# (SQLite is in the public domain: its blessing, from sqlite3.h)
sed -n '2,9p' "$WORK/libs/SQLite/sqlite3.h" | cut -c4- > "$PKG/licenses/SQLite-blessing"
# What emscripten 4.0.19 (Playground's base-image) links in: its runtime and system libraries (musl, libc++, libc++abi,
# compiler-rt), whose source comes with that compiler.
while read -r f h n; do
  cp "$(fetch "https://raw.githubusercontent.com/emscripten-core/emscripten/4.0.19/$f" "$h" "emscripten-4.0.19-$n")" "$PKG/licenses/emscripten-$n"
  libs="$libs emscripten-4.0.19-$n"
done <<EOF
LICENSE 620a78084fc7ca97c0b5dea9abf891f3ffcadfdbf305276f099c9c4e12fc1d86 LICENSE
system/lib/libc/musl/COPYRIGHT f9bc4423732350eb0b3f7ed7e91d530298476f8fec0c6c427a1c04ade22655af musl-COPYRIGHT
system/lib/libcxx/LICENSE.TXT 539dd7aed86e8a4f12cbdd0e6c50c189c7d74847e4fecc64ce2c6ee3a01da38b libcxx-LICENSE.TXT
system/lib/libcxxabi/LICENSE.TXT e2b35be49f7284a45b7baca8fc7b3ab7440e7902392b2528a457816b5bb2a15c libcxxabi-LICENSE.TXT
system/lib/compiler-rt/LICENSE.TXT 1a8f1058753f1ba890de984e48f0242a3a5c29a6a8f2ed9fd813f36985387e8d compiler-rt-LICENSE.TXT
EOF
# GPL-2.0-or-later (php-wasm): the complete source next to the package (scripts/tools/README.md, "GPL software")
fetch https://codeload.github.com/WordPress/wordpress-playground/tar.gz/refs/tags/v3.1.67 297d0c1a0b500404d08092f5bed417f1e7610ee948f14ec1d5eacefe23e37724 wordpress-playground-3.1.67.tar.gz > /dev/null
# (the npm tarballs as fetched, Composer's phar, WordPress Playground's tag with php-wasm's build, PHP's release, the
# libraries' tarballs, emscripten's license texts)
source_offer @php-wasm-node-3.1.67.tgz @php-wasm-universal-3.1.67.tgz @php-wasm-util-3.1.67.tgz @php-wasm-logger-3.1.67.tgz \
  @php-wasm-stream-compression-3.1.67.tgz @php-wasm-node-8-4-3.1.67.tgz ws-8.21.0.tgz ini-4.1.2.tgz wasm-feature-detect-1.8.0.tgz \
  composer-2.11.3.phar composer-2.11.3-LICENSE wordpress-playground-3.1.67.tar.gz php-8.4.28.tar.gz $libs
if [ -n "$NATIVE" ]; then
  case $(uname -m) in x86_64) a=x86_64 s=1aeed5bc7967977ca5b1da7163acd91bf9ba3ac56037045d4e91ee2ff2712bb7 ;; aarch64 | arm64) a=aarch64 s=0978d89157292bcc9268a34a73a4d5d2793f8dff1403b5138a94d2af6b7a09b0 ;; *) die "php: no static-php-cli build for $(uname -m)" ;; esac
  unpack_file() { t=$(fetch "$1" "$2" "$3"); mkdir -p "$4" && tar -xzf "$t" -C "$4"; }
  unpack_file "https://dl.static-php.dev/static-php-cli/common/php-8.4.23-cli-linux-$a.tar.gz" "$s" "php-8.4.23-cli-linux-$a.tar.gz" "$WORK/php-native"
  mkdir -p "$NATIVE/bin"
  cp "$WORK/php-native/php" "$NATIVE/bin/php"
  ln -sf bin/php "$NATIVE/php"
  printf '#!/bin/sh\nexec "$(dirname "$0")/bin/php" "$(dirname "$0")/composer.phar" "$@"\n' > "$NATIVE/composer" && chmod +x "$NATIVE/composer"
  cp "$composer" "$NATIVE/composer.phar"
fi
