# PostgreSQL (scripts/tools/build.sh postgres <out>): PGlite's npm release (PostgreSQL 19 for wasm, ElectricSQL's
# emscripten build) as it is (its ES modules, wasm, data and extension bundles; not its source maps, CommonJS or
# types), with our postgres (its server for many connections pgserve.mjs), initdb, psql, pg_isready and pg_dump
# (pglite-tools' wasm build of PostgreSQL's). --native: the tests' other side, this machine's psql and pg_isready
# (PostgreSQL's own, on PATH), and postgres, initdb and pg_dump on this node.
pg=$WORK/pglite
unpack https://registry.npmjs.org/@electric-sql/pglite/-/pglite-0.6.1.tgz 6eaf3e270abaa8619721afce0d75bc4530fc7ee4120c541cc84584be61923777 pglite-0.6.1.tgz "$pg"
vendor() {
  (cd "$1" && find . -type f ! -name '*.map' ! -name '*.cjs' ! -name '*.d.ts' ! -name '*.d.cts' ! -path './scripts/*' | LC_ALL=C sort) | while read -r f; do
    mkdir -p "$2/$(dirname "$f")" && cp "$1/$f" "$2/$f"
  done
}
vendor "$pg/dist" "$PKG/lib/pglite"
# pg_dump: pglite-tools' wasm build of PostgreSQL 19's (its libpq on two callbacks instead of a socket) and its
# emscripten module, whose factory the bundle does not export: exported here (pg_dump.mjs runs it in a thread).
tools=$WORK/pglite-tools
unpack https://registry.npmjs.org/@electric-sql/pglite-tools/-/pglite-tools-0.5.1.tgz d3d4438c8558f1adbe4d769a4d39e0e15c15506c6b7ce1ccadfb5405b4c78663 pglite-tools-0.5.1.tgz "$tools"
mkdir -p "$PKG/lib/pg_dump"
cp "$tools/dist/pg_dump.wasm" "$PKG/lib/pg_dump/"
node -e '
  const fs = require("node:fs"), [src, out] = process.argv.slice(1);
  const s = fs.readFileSync(src, "utf8"), end = "export{A as a,V as b};";
  if (!s.includes(end) || !s.startsWith("var O=Object.defineProperty;") || !s.includes("async function R(moduleArg={})")) { console.error("postgres: pglite-tools bundle not as expected: " + src); process.exit(1); }
  fs.writeFileSync(out, s.replace(end, "export{R as factory};").replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n"));
' "$tools/dist/chunk-RIXDUD2J.js" "$PKG/lib/pg_dump/pg_dump.mjs"
cp "$TOOLS/postgres/server.mjs" "$TOOLS/postgres/pgserve.mjs" "$TOOLS/postgres/psql.mjs" "$TOOLS/postgres/pgwire.mjs" "$TOOLS/postgres/pg_isready.mjs" "$TOOLS/postgres/pg_dump.mjs" "$PKG/lib/"
rmdir "$PKG/bin" 2>/dev/null || true
mkdir -p "$PKG/licenses"
cp "$pg/LICENSE" "$PKG/licenses/PGlite-LICENSE"
cp "$tools/LICENSE" "$PKG/licenses/pglite-tools-LICENSE"
cp "$TOOLS/postgres/POSTGRES-LICENSE" "$PKG/licenses/POSTGRES-LICENSE"
# ICU's license, in pglite.data (its files' offsets are in pglite.js).
node -e '
  const fs = require("node:fs"), [js, data, out] = process.argv.slice(1);
  const m = /\{filename:"\/pglite\/icu\/LICENSE",start:(\d+),end:(\d+)\}/.exec(fs.readFileSync(js, "utf8"));
  if (!m) { console.error("postgres: no ICU license in pglite.data"); process.exit(1); }
  fs.writeFileSync(out, fs.readFileSync(data).subarray(+m[1], +m[2]));
' "$pg/dist/pglite.js" "$pg/dist/pglite.data" "$PKG/licenses/ICU-LICENSE"
# The libraries PGlite's build links in: zlib 1.3.2, libxml2, libxslt and lz4 (pglite.wasm), OpenSSL 3.0.17
# (pgcrypto.so), OSSP uuid 1.6.2 (uuid-ossp.so); their projects' license texts (libxml2's, libxslt's and lz4's
# versions are not in the binaries: the texts of 2.14.5, 1.1.42 and 1.9.4).
lic() { cp "$(fetch "$1" "$2" "postgres-$3")" "$PKG/licenses/$3"; }
lic https://raw.githubusercontent.com/madler/zlib/v1.3.2/LICENSE e32ff4e00d9d94930537635291da39e7e612703334bf6fde8c7f1686fe8a45a2 zlib-LICENSE
lic https://raw.githubusercontent.com/GNOME/libxml2/v2.14.5/Copyright 5d4873884a890122a4b9b20ad56ac6f7da1d796a5bfcf04a427970ac96217626 libxml2-Copyright
lic https://raw.githubusercontent.com/GNOME/libxslt/v1.1.42/Copyright 7e48e290b6bfccc2ec1b297023a1d77f2fd87417f71fbb9f50aabef40a851819 libxslt-Copyright
lic https://raw.githubusercontent.com/lz4/lz4/v1.9.4/lib/LICENSE 8b58c446121a109ccf32edc094bba3010a3d85e4ee3702950db55e4d3e87736c lz4-LICENSE
lic https://raw.githubusercontent.com/openssl/openssl/openssl-3.0.17/LICENSE.txt 7d5450cb2d142651b8afa315b5f238efc805dad827d91ba367d8516bc9d49e7a OpenSSL-LICENSE.txt
lic https://raw.githubusercontent.com/pygame-web/ossp-uuid/779159b45f24b61d7773be5c1f86c85fa620db93/README 518d1c5a6de9a5e4efdab227036dce97cc7b8306e448d1654431c23e3b70818d OSSP-uuid-README
# The package's complete source: what this fetched (common/toolchain.sh).
source_offer
if [ -n "$NATIVE" ]; then
  for c in psql pg_isready; do p=$(command -v "$c") || die "postgres: --native needs PostgreSQL's $c on PATH"; ln -sf "$p" "$NATIVE/$c"; done
  for c in postgres initdb; do printf '#!/bin/sh\nexec node %s %s "$@"\n' "$PKG/lib/server.mjs" "$c" > "$NATIVE/$c" && chmod +x "$NATIVE/$c"; done
  # (pg_dump too: this machine's, PostgreSQL 16's, does not dump a server of 19; what its dumps are is tested by restoring
  # them with this machine's psql)
  printf '#!/bin/sh\nexec node %s "$@"\n' "$PKG/lib/pg_dump.mjs" > "$NATIVE/pg_dump" && chmod +x "$NATIVE/pg_dump"
fi
