# pandoc (scripts/tools/build.sh pandoc <out>): its tag built for wasm32-wasi by GHC's WebAssembly backend with cabal
# (common/toolchain.sh's setup_ghc_wasm), as pandoc's own wasm build is (its cabal.project's wasm32 stanza): pandoc-cli
# with Lua filters and its data files embedded, no server (cabal.project here). Its dependencies: the build plan's
# Hackage packages, hackage.txt's (each sdist and.cabal revision as fetched, sha256-checked, in a local repository:
# no index, no network for cabal), and its source-repository-packages at their commits with pandoc's wasm/patches.
# alex and happy, which two packages run while they build, are the plan's own, built for wasm32-wasi first and run
# here on node's WASI (wasm-run.mjs).
# --native: the tests' other side, pandoc's own 3.14 release for this machine (x86_64).
setup_ghc_wasm
src=$WORK/pandoc
fetch_git https://github.com/jgm/pandoc.git 3.14 3dde36a9ddd68b8677397d9c59c891d9b8763b89 "$src"
# The source-repository-packages of pandoc's cabal.project: <repository> <tag, or - for a commit> <commit> <dir> <patch>
d=$src/.webpod-deps
mkdir -p "$d"
while read -r repo tag commit dir patch; do
  fetch_git "$repo" "$tag" "$commit" "$d/$dir"
  patch -s -d "$d/$dir" -p1 < "$src/wasm/patches/$patch"
done <<EOF
https://github.com/snoyberg/conduit.git - 6b98f070fea09a3bf0a5d0897a2e27e3aa91c8fe conduit conduit-extra.patch
https://github.com/jappeace/ram.git - 6e49475ae7b4b3545923407388690234d838dc45 ram memory.patch
https://github.com/fpco/streaming-commons.git v0.2.3.1 ca45d29704d1da3e4246ab5b8b377477a8319632 streaming-commons streaming-commons.patch
https://github.com/snoyberg/xml.git xml-conduit/1.10.1.0 c9f95e31b0a512ee1a34aa6ca823c2fc7352e8a5 xml xml-conduit.patch
https://github.com/haskellari/splitmix.git v0.1.3.2 419c763825d6e0dceb266ef64e9cbcb7e07a481f splitmix splitmix.patch
https://github.com/hslua/hslua lua-2.3.4 f92b6f504e960abcc5522fd2abf3881968468bb8 hslua lua.patch
EOF
cp "$TOOLS/pandoc/cabal.project" "$src/cabal.project.webpod"
# The Hackage packages: a local no-index repository of their sdists, a revision's.cabal next to its sdist.
repo=$WORK/hackage
rm -rf "$repo" && mkdir -p "$repo"
grep -v '^#' "$TOOLS/pandoc/hackage.txt" | while read -r n v s r c; do
  cp "$(fetch "https://hackage.haskell.org/package/$n-$v/$n-$v.tar.gz" "$s" "hackage-$n-$v.tar.gz")" "$repo/$n-$v.tar.gz"
  [ -z "$r" ] || cp "$(fetch "https://hackage.haskell.org/package/$n-$v/revision/$r.cabal" "$c" "hackage-$n-$v-r$r.cabal")" "$repo/$n-$v.cabal"
done
# hslua-objectorientation 2.5.0's header declares hslua_get_caching_table int, its definition is void: a call of it
# through the header (hsllist.c: a Version's __index, PANDOC_VERSION[1] in a Lua filter) wasm-ld links to a stub that
# traps (signature_mismatch). A local package of its sdist with hslua-objectorientation.patch (the header's void).
tar -xzf "$repo/hslua-objectorientation-2.5.0.tar.gz" -C "$d" && mv "$d/hslua-objectorientation-2.5.0" "$d/hslua-objectorientation"
patch -s -d "$d/hslua-objectorientation" -p1 < "$TOOLS/pandoc/hslua-objectorientation.patch"
# cabal's configuration: that repository alone, ghc-wasm-meta's settings for Template Haskell (shared libraries).
# (its store and build directory out of the tree, which fetch_git makes again: a build again in the same WORK builds
# what changed)
export CABAL_DIR=$WORK/cabal
mkdir -p "$CABAL_DIR"
builddir=$WORK/dist-newstyle
cat > "$CABAL_DIR/config" <<EOF
repository webpod-hackage
  url: file+noindex://$repo
jobs: $(nproc)
executable-stripping: False
library-stripping: False
optimization: True
shared: True
library-for-ghci: False
EOF
# alex and happy, for this machine: the plan's, for wasm32-wasi, on node's WASI.
tools=$WORK/build-tools
mkdir -p "$tools/bin"
(cd "$WORK" && wasm32_wasi_cabal install --ignore-project --installdir="$tools/wasm" --install-method=copy --overwrite-policy=always "alex-$(awk '$1 == "alex" { print $2 }' "$TOOLS/pandoc/hackage.txt")" "happy-$(awk '$1 == "happy" { print $2 }' "$TOOLS/pandoc/hackage.txt")") > "$WORK/build-tools.log" 2>&1 || { tail -30 "$WORK/build-tools.log"; exit 1; }
for t in alex happy; do
  printf '#!/bin/sh\nexec "%s" --disable-warning=ExperimentalWarning "%s" "%s" "$@"\n' "$GHC_WASM/nodejs/bin/node" "$TOOLS/pandoc/wasm-run.mjs" "$tools/wasm/$t.wasm" > "$tools/bin/$t"
  chmod 755 "$tools/bin/$t"
done
(cd "$src" && PATH=$tools/bin:$PATH wasm32_wasi_cabal build --project-file=cabal.project.webpod --builddir="$builddir" pandoc-cli) > "$WORK/cabal-build.log" 2>&1 || { grep -B2 -A12 -E "rror" "$WORK/cabal-build.log" | head -60; exit 1; }
w=$(cd "$src" && wasm32_wasi_cabal list-bin --project-file=cabal.project.webpod --builddir="$builddir" pandoc-cli | tail -1)
# (a call wasm-ld linked to a trap, its arguments or result not the definition's, fails the build)
! grep -aq 'signature_mismatch:' "$w" || die "pandoc: calls of a signature not their function's, linked to a trap: $(grep -ao 'signature_mismatch:[A-Za-z0-9_]*' "$w" | sort -u | tr '\n' ' ')"
# its names out, then binaryen's -Oz, as pandoc's own optimized build (OPTIMIZE_WASM=1): 186 MB as linked, 63 MB
"$GHC_WASM/wasi-sdk/bin/llvm-strip" --strip-all -o "$WORK/pandoc-stripped.wasm" "$w"
wasm-opt -Oz "$WORK/pandoc-stripped.wasm" -o "$PKG/bin/pandoc.wasm"
# GMP, which GHC's ghc-internal links in (LGPL-3.0-or-later OR GPL-2.0-or-later): GHC's in-tree GMP 6.3.0, its tarball
# and GHC's patches of it at the commit of GHC's gmp-tarballs that the toolchain's GHC (its git commit) has, in the source.
gmp=https://gitlab.haskell.org/ghc/gmp-tarballs/-/raw/01149ce3471128e9fe0feca607579981f4b64395
gmp_tar=$(fetch "$gmp/gmp-6.3.0-nodoc.tar.xz" 5312838fe855512acfea6ea24197b8620643a823fe309dc6faceb3eee214f4f0 ghc-gmp-tarballs-01149ce3-gmp-6.3.0-nodoc.tar.xz)
fetch "$gmp/0001-Enable-building-for-wasm32-wasi.patch" 73a0bcf00cd4110d678c36c59c14f537563a4e0b302740d49f228727e1a80389 ghc-gmp-tarballs-01149ce3-0001-Enable-building-for-wasm32-wasi.patch > /dev/null
fetch "$gmp/gmpsrc.patch" f1af6ed279a5d960424083ef02e12d85b6f0943f89dc744526b4b17e64c94873 ghc-gmp-tarballs-01149ce3-gmpsrc.patch > /dev/null
# GHC's own runtime and libraries, which the toolchain's GHC links in: its source tree at the GHC's git commit
# (rts, ghc-prim, ghc-internal, base, ghc-bignum, ghc-boot-th, template-haskell,...), and those of its libraries that
# are packages of their own (bytestring, text, containers,...: boot.txt) as Hackage's sdists of those versions.
fetch_git https://github.com/ghc/ghc.git - e8c751198a5123e81eabbc3aaea1272bac43271c "$WORK/ghc"
mkdir -p "$WORK/boot"
grep -v '^#' "$TOOLS/pandoc/boot.txt" | while read -r n v s; do
  cp "$(fetch "https://hackage.haskell.org/package/$n-$v/$n-$v.tar.gz" "$s" "hackage-$n-$v.tar.gz")" "$WORK/boot/"
done
# The license texts of what it links: pandoc's (COPYING.md: GPL-2.0-or-later, and COPYRIGHT), each library's
# (licenses.mjs; GHC's own from those sdists, else GHC's LICENSE), GMP's.
mkdir -p "$PKG/licenses/libraries"
cp "$src/COPYING.md" "$src/COPYRIGHT" "$PKG/licenses/"
cp "$WORK/ghc/LICENSE" "$PKG/licenses/libraries/GHC-LICENSE"
for f in COPYING COPYING.LESSERv3 COPYINGv2 COPYINGv3; do tar -xJOf "$gmp_tar" "gmp-6.3.0/$f" > "$PKG/licenses/libraries/gmp-$f"; done
# (licenses/PACKAGES.txt: each license and the packages of it)
{ echo "The licenses of what pandoc.wasm links, a line each: a license (its.cabal's) and its packages; their texts are in libraries/."; node "$TOOLS/pandoc/licenses.mjs" "$builddir/cache/plan.json" "$repo" "$WORK/boot" "$PKG/licenses/libraries"; } > "$PKG/licenses/PACKAGES.txt"
# The package's complete source: what this fetched (common/toolchain.sh).
source_offer
if [ -n "$NATIVE" ]; then
  [ "$(uname -m)" = x86_64 ] || die "pandoc: --native is pandoc's x86_64 release"
  rm -rf "$WORK/native" && mkdir -p "$WORK/native"
  tar -xzf "$(fetch https://github.com/jgm/pandoc/releases/download/3.14/pandoc-3.14-linux-amd64.tar.gz c5f4720cdefb3f7bdc5d07202ef579feef0d1370773c873804dd8fdaa8c4f1b8 pandoc-3.14-linux-amd64.tar.gz)" -C "$WORK/native" --strip-components=1
  cp "$WORK/native/bin/pandoc" "$NATIVE/pandoc"
fi
