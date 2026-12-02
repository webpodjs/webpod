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
cp -r "$TOOLS/pyodide/src/bin/." "$PKG/bin/"
cp -r "$TOOLS/pyodide/src/lib" "$PKG/lib"
find "$PKG/lib" -name __pycache__ -prune -exec rm -rf {} +
# The licenses: Pyodide's (MPL-2.0), CPython's, and emscripten's (its runtime is in pyodide.asm.mjs), from their tags.
mkdir -p "$PKG/licenses"
cp "$(fetch https://raw.githubusercontent.com/pyodide/pyodide/314.0.8/LICENSE 1f256ecad192880510e84ad60474eab7589218784b9a50bc7ceee34c2b91f1d5 pyodide-314.0.8-LICENSE)" "$PKG/licenses/Pyodide-LICENSE"
cp "$(fetch https://raw.githubusercontent.com/python/cpython/v3.14.2/LICENSE b0e25a78cffb43f4d92de8b61ccfa1f1f98ecbc22330b54b5251e7b6ba010231 cpython-3.14.2-LICENSE)" "$PKG/licenses/CPython-LICENSE"
cp "$(fetch https://raw.githubusercontent.com/emscripten-core/emscripten/5.0.3/LICENSE 620a78084fc7ca97c0b5dea9abf891f3ffcadfdbf305276f099c9c4e12fc1d86 emscripten-5.0.3-LICENSE)" "$PKG/licenses/emscripten-LICENSE"
if [ -n "$NATIVE" ]; then
  py=$WORK/cpython-native
  unpack https://github.com/astral-sh/python-build-standalone/releases/download/20251217/cpython-3.14.2+20251217-x86_64-unknown-linux-gnu-install_only.tar.gz 5770ce51ee3010cc93951c4f78a84a6d284a129484d040ac23cb762f4005da44 cpython-3.14.2+20251217-x86_64-unknown-linux-gnu-install_only.tar.gz "$py"
  for c in python python3 python3.14; do printf '#!/bin/sh\nexec %s "$@"\n' "$py/bin/python3.14" > "$NATIVE/$c" && chmod +x "$NATIVE/$c"; done
  for c in pip pip3 pip3.14; do printf '#!/bin/sh\nexec %s -m pip "$@"\n' "$py/bin/python3.14" > "$NATIVE/$c" && chmod +x "$NATIVE/$c"; done
fi
