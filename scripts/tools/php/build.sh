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
# GPL-2.0-or-later (php-wasm): the complete source next to the package (scripts/tools/README.md, "GPL software")
fetch https://codeload.github.com/WordPress/wordpress-playground/tar.gz/refs/tags/v3.1.67 297d0c1a0b500404d08092f5bed417f1e7610ee948f14ec1d5eacefe23e37724 wordpress-playground-3.1.67.tar.gz > /dev/null
# (the npm tarballs as fetched, Composer's phar, WordPress Playground's tag with php-wasm's build, PHP's release)
source_offer @php-wasm-node-3.1.67.tgz @php-wasm-universal-3.1.67.tgz @php-wasm-util-3.1.67.tgz @php-wasm-logger-3.1.67.tgz \
  @php-wasm-stream-compression-3.1.67.tgz @php-wasm-node-8-4-3.1.67.tgz ws-8.21.0.tgz ini-4.1.2.tgz wasm-feature-detect-1.8.0.tgz \
  composer-2.11.3.phar composer-2.11.3-LICENSE wordpress-playground-3.1.67.tar.gz php-8.4.28.tar.gz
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
