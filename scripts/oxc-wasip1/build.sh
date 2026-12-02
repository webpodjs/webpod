#!/bin/sh
# oxlint's and oxfmt's napi bindings for wasm32-wasip1-threads, as npm packages (@webpodjs/oxlint-binding-wasm32-wasi,
# @webpodjs/oxfmt-binding-wasm32-wasi, the versions oxc's): oxc publishes native bindings only (@oxlint/binding-<platform>,
# @oxfmt/binding-<platform>), which host mode replaces with these (packages/host-exec/src/substitutes.js).
#   scripts/oxc-wasip1/build.sh <oxlint_vX.Y.Z> <out dir> [<upstream checkout>]
# The upstream tag (oxc-project/oxc) with this directory's patches: oxc.patch (the library only, no binary target; a
# WASI process starts in "/": the working directory from PWD; no symbolic links followed on WASI, where same-file has
# no handles) and ignore.patch (the ignore crate's directory entries on WASI, a platform it leaves unimplemented),
# built with napi-rs's CLI and emnapi of the versions oxc's catalog pins, tokio_unstable (tokio's multi-threaded
# runtime on wasi threads). Writes <out>/webpodjs-oxlint-binding-wasm32-wasi-<version>.tgz, the oxfmt one,
# <out>/SHA256SUMS and <out>/build-info.json. Needs git, node with npm, rustup and patch.
set -eu
tag=$1
out=$(mkdir -p "$2" && cd "$2" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
webpod=$(git -C "$here" rev-parse HEAD 2>/dev/null || echo unknown)
# The packages name that commit (package.json's webpod, the README's links): this directory has to be as it has it.
[ "$webpod" != unknown ] && [ -z "$(git -C "$here" status --porcelain -- .)" ] || { echo "$here: not as a commit has it (the packages name the commit): commit it first" >&2; exit 1; }
case "$tag" in oxlint_v[0-9]*.[0-9]*.[0-9]*) ;; *) echo "not an oxlint release tag: $tag" >&2; exit 1 ;; esac
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
src=${3:-}
if [ -z "$src" ]; then
  src=$work/oxc
  git -c advice.detachedHead=false clone -q --depth 1 --branch "$tag" https://github.com/oxc-project/oxc "$src"
fi
commit=$(git -C "$src" rev-parse HEAD)
version_of() { sed -n 's/^version = "\(.*\)"$/\1/p' "$src/apps/$1/Cargo.toml" | head -1; }
oxlint=$(version_of oxlint)
oxfmt=$(version_of oxfmt)
[ "oxlint_v$oxlint" = "$tag" ] || { echo "tag $tag, apps/oxlint/Cargo.toml says $oxlint" >&2; exit 1; }
# The JS tools of oxc's pnpm catalog, exactly: napi-rs's CLI and emnapi (linked into the wasm), and the runtime the
# packages depend on.
catalog() { node -e 'const want = process.argv[1]; for (const l of require("fs").readFileSync(process.argv[2], "utf8").split("\n")) { const m = /^  "?([^":]+)"?: (.*)$/.exec(l); if (m && m[1] === want) { console.log(m[2].trim()); break; } }' "$1" "$src/pnpm-workspace.yaml"; }
cli=$(catalog @napi-rs/cli); emnapi=$(catalog emnapi); core=$(catalog @emnapi/core); runtime=$(catalog @emnapi/runtime); wasmrt=$(catalog @napi-rs/wasm-runtime)
for v in "$cli" "$emnapi" "$core" "$runtime" "$wasmrt"; do printf '%s\n' "$v" | grep -Eq '^[0-9][0-9A-Za-z.+-]*$' || { echo "catalog: not an exact version: $v" >&2; exit 1; }; done
mkdir -p "$work/tools"
(cd "$work/tools" && echo '{"private":true}' > package.json && npm install --silent --no-audit --no-fund "@napi-rs/cli@$cli" "emnapi@$emnapi" "@emnapi/core@$core" "@emnapi/runtime@$runtime")
mkdir -p "$src/node_modules"
for p in emnapi @napi-rs @emnapi; do ln -sfn "$work/tools/node_modules/$p" "$src/node_modules/$p"; done
cd "$src"
rustup target add wasm32-wasip1-threads > /dev/null
# The ignore crate of the lockfile, patched, in place of the registry's.
ignore=$(awk '/^name = "ignore"$/ { getline; gsub(/version = |"/, ""); print; exit }' Cargo.lock)
cargo fetch --target wasm32-wasip1-threads > /dev/null
reg=$(ls -d "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/ignore-"$ignore" | head -1)
mkdir -p vendor && cp -R "$reg" vendor/ignore
(cd vendor/ignore && patch -s -p1 < "$here/ignore.patch")
git apply "$here/oxc.patch"
# The registry's sources are in the wasm by their paths (panic locations): as /cargo/..., the same bytes whatever
# $CARGO_HOME is (a CI runner's /home/runner/.cargo).
export RUSTFLAGS="--cfg tokio_unstable -C target-feature=+simd128 --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
napi=$work/tools/node_modules/.bin/napi
for app in oxlint oxfmt; do
  (cd "apps/$app" && "$napi" build --esm --platform --release --target wasm32-wasip1-threads --js ./bindings.js --dts ./bindings.d.ts --output-dir "$work/$app")
done
rustc=$(rustc --version)
deps="{\"@napi-rs/wasm-runtime\":\"$wasmrt\",\"@emnapi/core\":\"$core\",\"@emnapi/runtime\":\"$runtime\"}"
rm -f "$out/SHA256SUMS"
for app in oxlint oxfmt; do
  v=$(eval echo "\$$app")
  pkg=$work/package-$app
  mkdir -p "$pkg"
  for f in "$app.wasi.cjs" "$app.wasi-browser.js" "$app.wasm32-wasi.wasm" wasi-worker.mjs wasi-worker-browser.mjs; do cp "$work/$app/$f" "$pkg/"; done
  cp LICENSE THIRD-PARTY-LICENSE "$pkg/"
  node "$here/package.mjs" "$app" "$pkg" "$v" "$tag" "$commit" "$rustc" "$deps" "$webpod"
  (cd "$out" && npm pack --silent "$pkg" > /dev/null)
  (cd "$out" && sha256sum "webpodjs-$app-binding-wasm32-wasi-$v.tgz" >> SHA256SUMS)
done
node -e 'const [oxlint, oxfmt, tag, commit, rustc, deps, webpod] = process.argv.slice(1); console.log(JSON.stringify({ packages: { "@webpodjs/oxlint-binding-wasm32-wasi": oxlint, "@webpodjs/oxfmt-binding-wasm32-wasi": oxfmt }, tag, commit, rustc, dependencies: JSON.parse(deps), webpod }, null, 2))' "$oxlint" "$oxfmt" "$tag" "$commit" "$rustc" "$deps" "$webpod" > "$out/build-info.json"
echo "$out: oxlint $oxlint, oxfmt $oxfmt ($tag $commit), $rustc"
