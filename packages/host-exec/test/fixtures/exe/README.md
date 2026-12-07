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
BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/ts7-vite --build --wasm-cache <dir> # TypeScript 7.0.2's tsc -b on create-vite 9's react-ts (-> @webpodjs/typescript-wasip1)
MAX_THREADS=16 BUILD_ARGS='["run.cjs"]' node test/run.mjs --npm $F/pnpm12-tools --build # pnpm 12 installs 41 packages, its wasm threads light ones
```

pnpm 12's substitute was opt-in until (WEBPOD_HOST_PNPM_WASM=1, which run.cjs and exe.cjs still set for their
children); WEBPOD_HOST_PNPM_WASM=0 turns it off. Its
wasm threads are light threads: MAX_THREADS=16 is the SDK's limit (hostExec.maxThreads), which they are not
counted against; without it the harness has none. With --scripts, npm runs
pnpm's install script without it, which links a binary over the wrapper's bins as natively: node_modules differs from
native npm's in which one, the image's musl build (process.report's libc) instead of this machine's glibc one. PNPM_TEST_REGISTRY: the registry the native pnpm run uses
(behind a TLS-inspecting egress, a plain-HTTP proxy of the npm registry).

ts7-vite is create-vite 9.4.0's react-ts template, whose build is `tsc -b && vite build` with TypeScript 7.0.2: its
tsc is `@webpodjs/typescript-wasip1` (TypeScript publishes no wasip1 build of 7.0). Until that package is on the
registry, --wasm-cache gives it: a directory with `@webpodjs/typescript-wasip1@7.0.2/`, the tarball of
webpod-tools' `scripts/typescript-wasip1/build.sh v7.0.2 <out>` unpacked (its `package/`).
