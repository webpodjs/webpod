# DuckDB (scripts/tools/build.sh duckdb <out>): duckdb-wasm's npm release (DuckDB v1.4.3 built for WebAssembly by its
# project: its node build, the blocking API, and the eh module) and Apache Arrow's JavaScript (with flatbuffers and
# tslib), which it reads results with, as they are in their npm tarballs, in lib/node_modules; the json, parquet and icu
# extensions' wasm builds; our duckdb command (duckdb.mjs), DuckDB's CLI on them.
# --native: the tests' other side, DuckDB's own CLI, its v1.4.3 release for this machine.
npm_pkg() { # npm_pkg <name> <version> <sha256> <files>: of <name>@<version>'s tarball, the files matching the ERE <files>, in lib/node_modules/<name>
  d=$WORK/npm/$1
  unpack "https://registry.npmjs.org/$1/-/$(basename "$1")-$2.tgz" "$3" "$(echo "$1" | tr / -)-$2.tgz" "$d"
  (cd "$d" && find . -type f | sed 's|^\./||' | grep -E "^($4)\$" | LC_ALL=C sort) | while read -r f; do
    mkdir -p "$PKG/lib/node_modules/$1/$(dirname "$f")" && cp "$d/$f" "$PKG/lib/node_modules/$1/$f"
  done
}
npm_pkg @duckdb/duckdb-wasm 1.32.0 13c29d80888b795cb493b281685d3d3e1738db2fad50d419e2884c6585789722 'package\.json|dist/duckdb-node-blocking\.cjs|dist/duckdb-eh\.wasm'
# (Arrow's CommonJS build: not its ES modules, minified bundles, CLI or TypeScript)
npm_pkg apache-arrow 17.0.0 3517f9ef256e9e5bf819f92652028545131660784c68818604e9025ec643b317 'package\.json|LICENSE\.txt|NOTICE\.txt|([a-z0-9_]+/)*[A-Za-z0-9_.-]+\.js'
rm -rf "$PKG/lib/node_modules/apache-arrow/bin" "$PKG/lib/node_modules/apache-arrow/src"
rm -f "$PKG/lib/node_modules/apache-arrow/"*.min.js
npm_pkg flatbuffers 24.12.23 34365adda6849859c49f2336d6bb2bfdff25a48fd81d794ade1a4ace5f217457 'package\.json|LICENSE|js/.*\.js'
npm_pkg tslib 2.9.1 8092ae46b512c361b086443cc1b6ae94bfe2587b75034663e4b89d24ba40670a 'package\.json|LICENSE\.txt|CopyrightNotice\.txt|tslib\.js'
# The extensions the native CLI has linked in (but its shell's and autocomplete): DuckDB's wasm builds of them, from its
# extension repository, which duckdb.mjs reads (lib/extensions/<version>/wasm_eh) where duckdb-wasm would download them.
mkdir -p "$PKG/lib/extensions/v1.4.3/wasm_eh"
while read -r e h; do
  cp "$(fetch "https://extensions.duckdb.org/v1.4.3/wasm_eh/$e.duckdb_extension.wasm" "$h" "duckdb-1.4.3-wasm_eh-$e.duckdb_extension.wasm")" "$PKG/lib/extensions/v1.4.3/wasm_eh/$e.duckdb_extension.wasm"
done <<EOF
json b997276c8e15cc3ebdeda340d73d15dc1c4f4755ad281280451cb0a2f79302e9
parquet 22765c8f7dc741cda2b571a66ac7bb355295d7d69a6c37e5315b265672984f55
icu c152a87bf98d792ad64ef0b7bf2df89ab06ace37f49edd00b378da6163e8b38c
EOF
cp "$TOOLS/duckdb/duckdb.mjs" "$PKG/lib/"
printf '#!/usr/bin/env node\nimport(require("node:url").pathToFileURL(require("node:path").join(__dirname, "../lib/duckdb.mjs")).href);\n' > "$PKG/bin/duckdb"
chmod 755 "$PKG/bin/duckdb"
mkdir -p "$PKG/licenses"
m=$PKG/lib/node_modules
# (duckdb-wasm's npm tarball has none: its repository's, at the tag)
cp "$(fetch https://raw.githubusercontent.com/duckdb/duckdb-wasm/v1.32.0/LICENSE 7e17fd31249fa875cb3b1c5e05c6c3e99b75509f6a2804ca176c217834de1dcb duckdb-wasm-1.32.0-LICENSE)" "$PKG/licenses/duckdb-wasm-LICENSE"
cp "$m/apache-arrow/LICENSE.txt" "$PKG/licenses/apache-arrow-LICENSE.txt"
cp "$m/apache-arrow/NOTICE.txt" "$PKG/licenses/apache-arrow-NOTICE.txt"
cp "$m/flatbuffers/LICENSE" "$PKG/licenses/flatbuffers-LICENSE"
cp "$m/tslib/LICENSE.txt" "$PKG/licenses/tslib-LICENSE.txt"
# DuckDB's license and its third-party code's (third_party/ of the tag: what the wasm has, and some more)
while read -r h f; do
  cp "$(fetch "https://raw.githubusercontent.com/duckdb/duckdb/v1.4.3/$f" "$h" "duckdb-1.4.3-$(echo "$f" | tr / -)")" "$PKG/licenses/duckdb-$(echo "$f" | sed 's|^third_party/||; s|^extension/icu/third_party/||; s|/thrift/|/|' | tr / -)"
done <<EOF
7e17fd31249fa875cb3b1c5e05c6c3e99b75509f6a2804ca176c217834de1dcb LICENSE
f0e4446e54a2cee165d69e007f4787183d497c709664e79d6955691bfeb3f837 extension/icu/third_party/icu/LICENSE
3d180008e36922a4e8daec11c34c7af264fed5962d07924aea928c38e8663c94 third_party/brotli/LICENSE
eaf0df40f77e929cd83cd4485de2bdf806c7908db84a52007a700588f6566331 third_party/concurrentqueue/LICENSE
23f18e03dc49df91622fe2a76176497404e46ced8a715d9d2b67a7446571cca3 third_party/fast_float/LICENSE
9ff562631a04b8cb1030c53fdf461bd749c9af0655d86e4f17eb270e935a7fe2 third_party/fastpforlib/LICENSE
825c9324e70f8c839c8ba910543dd4a7daee243b86ef960594c11381a19980b8 third_party/fmt/LICENSE
20e9c14ff437a73a6e2b105f1b5aaf9ef24a84d962741c0ab01d04b4910294ab third_party/fsst/LICENSE
3a3fcdbaecbeb1e7dea97843961100c637766e59de4674fed809760283b716e1 third_party/hyperloglog/LICENSE
077815ffd10f0677d060e9d5c0059592d28c41d1e9985c848435e0ea17ea06c3 third_party/jaro_winkler/LICENSE
2780b6375a5ab1901472b7694958dd0c8c1381a21f0765cbb64e1923d94c6717 third_party/libpg_query/LICENSE
99b8d2d8011d1ce548c5aaf3270c6bee014507fa821c4f9a7e300a9e11015db7 third_party/lz4/LICENSE
9b405ef4c89342f5eae1dd828882f931747f71001cfba7d114801039b52ad09b third_party/mbedtls/LICENSE
0115478d567121238cf6cc1c0c361926cf07a49d9e4c9e66da97fac6a01646b3 third_party/miniz/LICENSE
70b6a7d630fae9f49643f9b16bee42a2feda68301f9c14470e7fb5ad0599bb9f third_party/parquet/LICENSE
3febf788fd814bf1f350db169bdc51b28ff7e7596ff1f09cc0181e4fde42b480 third_party/pcg/LICENSE
323fc18e35fcf058d69d684022ef844f206cb8fefb2bac1298fa1767e0b9ae38 third_party/pdqsort/LICENSE
6040cda75d90b1738292a631d89934c411ef7ffd543c4d6a1b7edfc8edf29449 third_party/re2/LICENSE
3c3a838f6ac2201bb8255b374fad34e3e1de07940c3acdc09e661e118fb75078 third_party/ska_sort/LICENSE
3b9cac57dbb2d7ec76298cb0d33afe12f891e1d0dbb38ff17993a14f3480ee7c third_party/skiplist/LICENSE
55172044f7e241207117448a4d9d6ba1d0925c8ad66b5d4c08c70adfa9cc3de6 third_party/snappy/LICENSE
f6f9e4c0e737728ca980de8595ded046d5e077017c1bb0ee05dc794a01434dae third_party/snowball/LICENSE
43070e2d4e532684de521b885f385d0841030efa2b1a20bafb76133a5e1379c1 third_party/tdigest/LICENSE
5ded9726da6c5360c0b0ba0725455f57b367dc9b4954bed7ca8f235d26cee33b third_party/tdigest/NOTICES
23df881cec3192d1f4474633c14eb2ec30a45b84f8daeb82b9de5d2bd3ac8218 third_party/thrift/thrift/LICENSE
fbc720fcc90fb44396985646f67e4d19be03e0c0539f7138ed9dc6efba49dc49 third_party/utf8proc/LICENSE
12dd392860ea2a3633bce5f33d7eebd4308a7e3386b4372260e5e72be7a64033 third_party/vergesort/LICENSE
734d7fb3eb56f0a04e6b7ab0c5d3634624a8bfaa2acc87a2c03a029b20868cf8 third_party/yyjson/LICENSE
8b7bc50ec3ecee27224e17d4d316a939fa2ddda9c88e0ddc2f059ce432edbfb9 third_party/zstd/LICENSE
EOF
# The package's complete source: what this fetched (common/toolchain.sh).
source_offer
if [ -n "$NATIVE" ]; then
  case $(uname -m) in x86_64) a=amd64 s=7a9e36141a71a353f54dfbeed607a5218c3425ce2d417610da08443259a12f7c ;; aarch64 | arm64) a=arm64 s=6893c384ecd182bce637e18a715f750e8c79b8650504f5d61865c702ee523d9a ;; *) die "duckdb: no DuckDB CLI release for $(uname -m)" ;; esac
  z=$(fetch "https://github.com/duckdb/duckdb/releases/download/v1.4.3/duckdb_cli-linux-$a.zip" "$s" "duckdb_cli-1.4.3-linux-$a.zip")
  rm -rf "$WORK/native" && mkdir -p "$WORK/native"
  if command -v unzip >/dev/null; then unzip -q -o "$z" -d "$WORK/native"; else python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$z" "$WORK/native"; fi
  cp "$WORK/native/duckdb" "$NATIVE/duckdb" && chmod 755 "$NATIVE/duckdb"
fi
