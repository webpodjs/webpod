# Pyodide (scripts/tools/build.sh pyodide <out>): no build of its own. Pyodide's npm package as it is (its tarball,
# sha256-pinned; the registry's sha512 integrity in tool.json) under pyodide/, webpod's runtime beside it (src/: bin/,
# lib/). --native: CPython of the same version (python-build-standalone's build, sha256-pinned) as the tests' python3
# and pip.
tgz=$(fetch "https://registry.npmjs.org/pyodide/-/pyodide-314.0.8.tgz" 9a52704e0ae5b07aaacb8e4fed9f1658e8024694a078695ea45ac79dee4cefcb pyodide-314.0.8.tgz)
src=$WORK/pyodide
rm -rf "$src" && mkdir -p "$src" && tar -xzf "$tgz" -C "$src" --strip-components=1
mkdir -p "$PKG/pyodide"
# What node's loader reads (pyodide.mjs imports pyodide.asm.mjs, which loads the wasm, the standard library and the
# lock); not the browser's script, the type declarations or the source maps.
for f in pyodide.mjs pyodide.asm.mjs pyodide.asm.wasm python_stdlib.zip pyodide-lock.json package.json README.md; do cp "$src/$f" "$PKG/pyodide/"; done
# pip's resolver: Pyodide's micropip (its lock's wheel, from Pyodide's CDN for this version), loaded from pyodide/.
cp "$(fetch https://cdn.jsdelivr.net/pyodide/v314.0.8/full/micropip-0.11.1-py3-none-any.whl e2d52886594fd4cd0d0847110a1c34ae0134d3a970eb4496d3b5eb31ee2d8af6 micropip-0.11.1-py3-none-any.whl)" "$PKG/pyodide/"
cp -r "$TOOLS/pyodide/src/bin/." "$PKG/bin/"
cp -r "$TOOLS/pyodide/src/lib" "$PKG/lib"
find "$PKG/lib" -name __pycache__ -prune -exec rm -rf {} +
# zoneinfo's time zones (a system's /usr/share/zoneinfo, which Pyodide has not got): the tzdata package (its lock's
# wheel), imported from the wheel itself (lib/stdlib/ is on sys.path, setup.py).
mkdir -p "$PKG/lib/stdlib"
cp "$(fetch https://cdn.jsdelivr.net/pyodide/v314.0.8/full/tzdata-2025.3-py2.py3-none-any.whl 9ce669f4f075843c7ff6a3f3dc306ebafa504717ec7beb6aa2233693722ddcfc tzdata-2025.3-py2.py3-none-any.whl)" "$PKG/lib/stdlib/"
# CPython 3.14.2's venv module, which Pyodide's standard library leaves out (lib/webpod_py/venv.py builds on it).
for f in __init__.py:7809e724064dffa5d9187a10684ac78ec009b1ff5e75154463e37e05fd8f31df __main__.py:ac861a02c7483fa4a67449a61b79d82723d94676860173b3580d9a9322807153 \
  scripts/common/activate:aba58c76034e4c5ddf9e2351070827d3082606c302d0174d387d2b7e97811b0b scripts/common/activate.fish:2bcbb64b5d7bb78f5ec87cbd134cc39e98186dd77627b6548261ae67f4fea6df \
  scripts/common/Activate.ps1:5048933e070dfd063dcff5ab368ddface38ad296ec9795a49259e66333c086b3 scripts/posix/activate.csh:b6fe3df9dbec251d6367ae2cdeffd43f3faa88e011fad9a67e6bfd9399eb51f1; do
  mkdir -p "$PKG/lib/stdlib/venv/$(dirname "${f%%:*}")"
  cp "$(fetch "https://raw.githubusercontent.com/python/cpython/v3.14.2/Lib/venv/${f%%:*}" "${f#*:}" "cpython-3.14.2-venv-$(echo "${f%%:*}" | tr / -)")" "$PKG/lib/stdlib/venv/${f%%:*}"
done
# The licenses: Pyodide's (MPL-2.0), CPython's, and emscripten's (its runtime is in pyodide.asm.mjs), from their tags.
mkdir -p "$PKG/licenses"
cp "$(fetch https://raw.githubusercontent.com/pyodide/pyodide/314.0.8/LICENSE 1f256ecad192880510e84ad60474eab7589218784b9a50bc7ceee34c2b91f1d5 pyodide-314.0.8-LICENSE)" "$PKG/licenses/Pyodide-LICENSE"
cp "$(fetch https://raw.githubusercontent.com/python/cpython/v3.14.2/LICENSE b0e25a78cffb43f4d92de8b61ccfa1f1f98ecbc22330b54b5251e7b6ba010231 cpython-3.14.2-LICENSE)" "$PKG/licenses/CPython-LICENSE"
cp "$(fetch https://raw.githubusercontent.com/emscripten-core/emscripten/5.0.3/LICENSE 620a78084fc7ca97c0b5dea9abf891f3ffcadfdbf305276f099c9c4e12fc1d86 emscripten-5.0.3-LICENSE)" "$PKG/licenses/emscripten-LICENSE"
# What pyodide.asm.wasm links in besides CPython (Pyodide 314.0.8's cpython/Makefile and Makefile.envs): CPython's
# own third-party notices (Doc/license.rst: expat, libmpdec, HACL*, ...), emscripten's ports zlib 1.3.1 and bzip2 1.0.6,
# libffi (Pyodide's commit), xz 5.2.2's liblzma (public domain), zstd 1.5.7, SQLite 3.39.0, emscripten's libc++ and
# libc++abi; and the tzdata wheel's (Apache-2.0).
lic() { cp "$(fetch "$1" "$2" "pyodide-$3")" "$PKG/licenses/$3"; }
lic https://raw.githubusercontent.com/python/cpython/v3.14.2/Doc/license.rst c695d550b135e53e38807e76496d1db17d22c40e461d1f3f354c86188d3305dd CPython-license.rst
lic https://raw.githubusercontent.com/madler/zlib/v1.3.1/LICENSE 845efc77857d485d91fb3e0b884aaa929368c717ae8186b66fe1ed2495753243 zlib-LICENSE
lic https://gitlab.com/bzip2/bzip2/-/raw/bzip2-1.0.6/LICENSE 4919cfb14a73cd64fcef67b107613970cf1659a09aa675dba31314f373bc7204 bzip2-LICENSE
lic https://raw.githubusercontent.com/libffi/libffi/f08493d249d2067c8b3207ba46693dd858f95db3/LICENSE 2c9c2acb9743e6b007b91350475308aee44691d96aa20eacef8e199988c8c388 libffi-LICENSE
lic https://raw.githubusercontent.com/tukaani-project/xz/v5.2.2/COPYING c4f8e14fafe458d84808a4cd8b69f94673ebe2bf8fc992291629a69ac12218f8 xz-COPYING
lic https://raw.githubusercontent.com/python/cpython-source-deps/zstd-1.5.7/LICENSE 7055266497633c9025b777c78eb7235af13922117480ed5c674677adc381c9d8 zstd-LICENSE
lic https://raw.githubusercontent.com/sqlite/sqlite/version-3.39.0/LICENSE.md 9c6479123f32a1ed50d9a0af203dfe8972e65035b0cdeef436b5f8d0924517fe SQLite-LICENSE.md
lic https://raw.githubusercontent.com/emscripten-core/emscripten/5.0.3/system/lib/libcxx/LICENSE.TXT 539dd7aed86e8a4f12cbdd0e6c50c189c7d74847e4fecc64ce2c6ee3a01da38b libcxx-LICENSE.TXT
lic https://raw.githubusercontent.com/emscripten-core/emscripten/5.0.3/system/lib/libcxxabi/LICENSE.TXT e2b35be49f7284a45b7baca8fc7b3ab7440e7902392b2528a457816b5bb2a15c libcxxabi-LICENSE.TXT
(cd "$PKG/licenses" && unzip -p "$PKG/lib/stdlib/tzdata-2025.3-py2.py3-none-any.whl" tzdata-2025.3.dist-info/licenses/LICENSE > tzdata-LICENSE \
  && unzip -p "$PKG/lib/stdlib/tzdata-2025.3-py2.py3-none-any.whl" tzdata-2025.3.dist-info/licenses/licenses/LICENSE_APACHE > tzdata-LICENSE_APACHE) || die "pyodide: tzdata's license"
# The package's complete source: what this fetched (common/toolchain.sh).
source_offer
if [ -n "$NATIVE" ]; then
  py=$WORK/cpython-native
  unpack https://github.com/astral-sh/python-build-standalone/releases/download/20251217/cpython-3.14.2+20251217-x86_64-unknown-linux-gnu-install_only.tar.gz 5770ce51ee3010cc93951c4f78a84a6d284a129484d040ac23cb762f4005da44 cpython-3.14.2+20251217-x86_64-unknown-linux-gnu-install_only.tar.gz "$py"
  for c in python python3 python3.14; do printf '#!/bin/sh\nexec %s "$@"\n' "$py/bin/python3.14" > "$NATIVE/$c" && chmod +x "$NATIVE/$c"; done
  for c in pip pip3 pip3.14; do printf '#!/bin/sh\nexec %s -m pip "$@"\n' "$py/bin/python3.14" > "$NATIVE/$c" && chmod +x "$NATIVE/$c"; done
fi
