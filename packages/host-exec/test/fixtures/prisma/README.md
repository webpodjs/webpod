# prisma fixtures

prisma 7 projects run with run.mjs --npm --build: npm install in host mode, then run.cjs twice, its dist/ compared with
a native run's (sha1). prisma's CLI makes sure its schema engine binary is installed before generate and would download
it (src/compat.js names webpod's instead).

```sh
cd packages/host-exec
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm test/fixtures/prisma/sqlite --build # prisma generate (prisma-client)
```

Behind a TLS-inspecting egress gateway add PW_IGNORE_HTTPS_ERRORS=1; BROWSERS=chromium for one browser.
