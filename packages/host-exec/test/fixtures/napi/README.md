# napi-rs / wasm substitute fixtures

Projects whose native addons host mode replaces with their wasm builds (src/substitutes.js, src/impl-napi.js). Each runs with run.mjs --npm --build: npm install in host mode, then the build command twice (the first fetches and compiles the substitutes), its dist/ compared with a native run's (sha1).

```sh
cd packages/host-exec
F=test/fixtures/napi
node test/run.mjs --npm $F/tw-vite --build # tailwind 4, @tailwindcss/vite on vite 8 (oxide, rolldown, lightningcss)
BUILD_ARGS='["node_modules/@tailwindcss/cli/dist/index.mjs","-i","src/in.css","-o","dist/out.css"]' \
  node test/run.mjs --npm $F/tw-cli --build # tailwind 4, @tailwindcss/cli (oxide)
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/jest30 --build # jest 30 (unrs-resolver; its test environment needs vm contexts)
BUILD_ARGS='["node_modules/@rsbuild/core/bin/rsbuild.js","build"]' \
  node test/run.mjs --npm $F/rsbuild --build # rsbuild 2 (@rspack/binding)
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/rspack --build # rspack 1 (target "browserslist", a context module of 300 files) and @swc/html
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/napi-misc --build # oxc-parser, oxc-resolver, oxc-transform, unrs-resolver, astro's compiler
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/swc --build # @swc/core's API on @swc/wasm
node test/run.mjs --npm $F/vite-react-swc --build # vite 7 + @vitejs/plugin-react-swc: build
BUILD_ARGS='["dev.cjs"]' node test/run.mjs --npm $F/vite-react-swc --build #... and the dev server's modules
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/swc-jest --build # jest 30 + @swc/jest (its test environment needs vm contexts)
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/parcel-watcher --build # @parcel/watcher on fs.watch, tailwind --watch
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/sharp --build # sharp (its own @img/sharp-wasm32: emscripten pthreads on worker_threads)
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/password-hash --scripts --build # bcrypt and argon2 (node-gyp) on bcryptjs and @node-rs/argon2's wasm32-wasi build
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/oxc --build # oxlint and oxfmt on @webpodjs/<app>-binding-wasm32-wasi (webpod-tools' scripts/oxc-wasip1; --wasm-cache <dir> until they are published)
BUILD_ARGS='["run.cjs"]' BUILD_TIMEOUT=600000 \
  node test/run.mjs --npm $F/astro --build # astro 7 build beside a busy process (compiler, rolldown, satteri)
```

better-sqlite3 under drizzle-orm (its migrator on drizzle/, CRUD, joins, transactions) and prisma's client on @prisma/adapter-better-sqlite3 runs with --project: 12.x's addon comes from its install script (prebuild-install downloads it from GitHub), which --npm leaves out (and the harness's network cannot fetch). generated/ is `prisma generate`'s client of prisma/schema.prisma (prisma 7.10.1), its TypeScript stripped (node's module.stripTypeScriptTypes, imports of.ts as.js); prisma/init.sql is `prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script`.

```sh
(cd $F/better-sqlite3 && npm ci)
node test/run.mjs --project $F/better-sqlite3 $F/better-sqlite3/cmds.json
```

sqlite3 (node-sqlite3 5.x and 6.x: its binding on SQLite's wasm build, src/impl-node-sqlite3.js) runs with --project as well: its addon comes from prebuild-install's download at the native install (the host's leaves a placeholder, src/spawn-route.js sqlite3Install). cmds.json: the API (open, run, get, all, each, map, parameters, types, errors, statements, serialize, configure, a second process, close), the trace / profile / change events, knex 3 and sequelize 6 (its dates), interrupt(), the queue with every kind of parameter (queue.cjs), two processes writing in transactions (multi.cjs).

```sh
(cd $F/node-sqlite3 && npm ci)
node test/run.mjs --project $F/node-sqlite3 $F/node-sqlite3/cmds.json
```

nx 24 runs with --project too: npm workspaces of two projects, whose build targets run node (nx:run-commands; nx:run-script's `npm run` needs npm on the PATH, which the harness has not), and nx's commands: show projects, run-many twice (the second from nx's cache), graph --file. Host mode is musl, so nx's musl addon is installed beside the native one; the harness packs no symlinks, so cmds.json's first command makes npm's workspace links. On Firefox `nx show projects` lists the two in the other order (nx sorts by the roots' length with a comparator that never returns 0, which SpiderMonkey's sort orders otherwise): show-sorted compares them sorted.

```sh
(cd $F/nx && npm ci && npm install --no-save --force @nx/nx-linux-x64-musl@24.1.0)
PROJECT_SKIP='^/node_modules/@nx/nx-linux-x64-gnu/|^/\.nx/' node test/run.mjs --project $F/nx $F/nx/cmds.json
```

lmdb 2.5.3, and 2.8.5 and 3.5.9 as the package's aliases lmdb28 and lmdb3 (@parcel/cache's, Angular's persistent build cache's; LMDB=lmdb28 or lmdb3 in a command's env), run with --project, against the real addons natively: its API as gatsby uses it and more (api.cjs, compressed and not), what 2.8 and 3.x have beyond (api-new.cjs: asynchronous gets, exclusiveStart and inclusiveEnd, ifLessThan, asynchronous transaction callbacks, 3.x's getWriteTxnId, directWrite, locks, user shared buffers), two processes taking turns and racing (processes.cjs), a process killed in a write transaction (stale.cjs), and timings on stderr (perf.cjs: 100k entries; get, getRange, transactions, async batches, 20 KB values, reopening). The cases lmdb-*, lmdb28-* and lmdb3-* (test/cases.js) run lmdb's JS with placeholder addons (test/fixtures/lmdb).

```sh
(cd $F/lmdb && npm ci)
node test/run.mjs --project $F/lmdb $F/lmdb/cmds.json
```

sharp 0.32.6 (gatsby-plugin-sharp's; its binding is @img/sharp-wasm32 0.33.5's, src/impl-sharp.js, which needs @emnapi/runtime 1.2.0) runs with --project: its install script downloads libvips for the platform it runs on, and host mode is musl, so overlay/ has the linuxmusl-x64 addon's place (a placeholder) and its vendor/versions.json; the wasm packages come from the registry, or from a cache made with FETCH (node -e "$FETCH" @img/sharp-wasm32 0.33.5 <cache> <registry>, the same for @emnapi/runtime 1.2.0; FETCH is src/substitutes.js's) given as --wasm-cache <cache>. run.cjs prints what does not depend on libvips' version (host mode's is 8.15): sizes, formats, channels. parallel.cjs: eight operations at once at concurrency 4 (seven emscripten pthreads, light threads in host mode), then process.exit with the threads still there.

```sh
(cd $F/sharp032 && npm ci)
PROJECT_SKIP='/sharp/vendor/' PROJECT_OVERLAY=$F/sharp032/overlay node test/run.mjs --project $F/sharp032 $F/sharp032/cmds.json
```

node-addon-require-builtin 0.1.10 (its binding is node's internal require of host mode's lib, src/impl-napi.js requireBuiltinBinding) runs with --project, its glibc and musl platform packages both installed (host mode is musl, so its loader looks for the musl one there). builtin.cjs: internal modules by id, the refusals, getBindingInfo. hmr.mjs: cordis's loader with its HMR plugin (which reads node's module cache through the addon) watching src/; src/value.mjs, which src/plugin.mjs imports, is changed twice, and the plugin reloads with each new value (host mode's loadCache, src/impl-esm.js moduleCache).

```sh
(cd $F/require-builtin && npm ci --os=linux --cpu=x64 --libc=glibc --libc=musl)
node test/run.mjs --project $F/require-builtin $F/require-builtin/cmds.json
```

Behind a TLS-inspecting egress gateway add PW_IGNORE_HTTPS_ERRORS=1; BROWSERS=chromium for one browser.
