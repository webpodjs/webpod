# PostgreSQL (scripts/tools/build.sh postgres <out>): PGlite's npm release (PostgreSQL 19 for wasm, ElectricSQL's
# emscripten build) and pglite-socket's, as they are (their ES modules, wasm, data and extension bundles; not their
# source maps, CommonJS or types), with our postgres, initdb, psql and pg_isready. --native: the tests' other side, this
# machine's psql and pg_isready (PostgreSQL's own, on PATH), and postgres and initdb on this node.
pg=$WORK/pglite
unpack https://registry.npmjs.org/@electric-sql/pglite/-/pglite-0.6.1.tgz 6eaf3e270abaa8619721afce0d75bc4530fc7ee4120c541cc84584be61923777 pglite-0.6.1.tgz "$pg"
ps=$WORK/pglite-socket
unpack https://registry.npmjs.org/@electric-sql/pglite-socket/-/pglite-socket-0.3.1.tgz 99e049741303cbea13a0773ae182de407def95278038951f1c3f1afb261af269 pglite-socket-0.3.1.tgz "$ps"
vendor() {
  (cd "$1" && find . -type f ! -name '*.map' ! -name '*.cjs' ! -name '*.d.ts' ! -name '*.d.cts' ! -path './scripts/*' | LC_ALL=C sort) | while read -r f; do
    mkdir -p "$2/$(dirname "$f")" && cp "$1/$f" "$2/$f"
  done
}
vendor "$pg/dist" "$PKG/lib/pglite"
vendor "$ps/dist" "$PKG/lib/pglite-socket"
cp "$TOOLS/postgres/server.mjs" "$TOOLS/postgres/psql.mjs" "$TOOLS/postgres/pgwire.mjs" "$TOOLS/postgres/pg_isready.mjs" "$PKG/lib/"
rmdir "$PKG/bin" 2>/dev/null || true
mkdir -p "$PKG/licenses"
cp "$pg/LICENSE" "$PKG/licenses/PGlite-LICENSE"
cp "$TOOLS/postgres/POSTGRES-LICENSE" "$PKG/licenses/POSTGRES-LICENSE"
cp "$ps/LICENSE" "$PKG/licenses/pglite-socket-LICENSE"
# ICU's license, in pglite.data (its files' offsets are in pglite.js).
node -e '
  const fs = require("node:fs"), [js, data, out] = process.argv.slice(1);
  const m = /\{filename:"\/pglite\/icu\/LICENSE",start:(\d+),end:(\d+)\}/.exec(fs.readFileSync(js, "utf8"));
  if (!m) { console.error("postgres: no ICU license in pglite.data"); process.exit(1); }
  fs.writeFileSync(out, fs.readFileSync(data).subarray(+m[1], +m[2]));
' "$pg/dist/pglite.js" "$pg/dist/pglite.data" "$PKG/licenses/ICU-LICENSE"
if [ -n "$NATIVE" ]; then
  for c in psql pg_isready; do p=$(command -v "$c") || die "postgres: --native needs PostgreSQL's $c on PATH"; ln -sf "$p" "$NATIVE/$c"; done
  for c in postgres initdb; do printf '#!/bin/sh\nexec node %s %s "$@"\n' "$PKG/lib/server.mjs" "$c" > "$NATIVE/$c" && chmod +x "$NATIVE/$c"; done
fi
