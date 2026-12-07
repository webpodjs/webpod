# prisma fixtures

prisma 7 projects run with run.mjs --npm --build: npm install in host mode, then run.cjs twice, its dist/ compared with a native run's (sha1). prisma's CLI makes sure its schema engine binary is installed before its commands and would download it: src/compat.js names webpod's instead (src/prisma-engine.js, the engine's wasm build on SQLite), which fetches @prisma/schema-engine-wasm and @prisma/adapter-better-sqlite3 into the cache on first use.

```sh
cd packages/host-exec
BUILD_ARGS='["run.cjs"]' BUILD_TIMEOUT=600000 node test/run.mjs --npm test/fixtures/prisma/sqlite --build
```

sqlite: prisma generate (the prisma-client generator), then db push, db execute, migrate diff, db pull, migrate reset, migrate dev and migrate status on dev.db; dist/result.txt has their output and the database's tables and rows.

Behind a TLS-inspecting egress gateway add PW_IGNORE_HTTPS_ERRORS=1; BROWSERS=chromium for one browser.
