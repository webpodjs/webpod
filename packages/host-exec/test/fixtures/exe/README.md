# Native executable substitute fixtures

Projects whose native executables host mode replaces with official builds of the same version (src/substitutes.js
EXEC and SCRIPT). Each runs with run.mjs --npm --build: npm install in host mode, then the command twice, its dist/
compared with a native run's (sha1).

```sh
cd packages/host-exec
F=test/fixtures/exe
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/pnpm12 --scripts --build # pnpm 12 through its wrapper (bin/pnpm.mjs -> @pnpm/wasm)
BUILD_ARGS='["exe.cjs"]' node test/run.mjs --npm $F/pnpm12 --build # pnpm 12's binary spawned (-> @pnpm/wasm)
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/ts7 --build # TypeScript 7.1 nightly's tsc (-> @typescript/typescript-wasip1-wasm)
```

With --scripts, node_modules differs from native npm's in pnpm's four bins, by design: pnpm's install script, which
links its binary over them, does not run on the host. PNPM_TEST_REGISTRY: the registry the native pnpm run uses
(behind a TLS-inspecting egress, a plain-HTTP proxy of the npm registry).
