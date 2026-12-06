# Package-manager fixtures

Package managers in host mode: each fixture's commands (`cmds.json`) run with run.mjs --project, natively first in the
fixture's directory, then in host mode in each browser, their stdout compared (an install's exit code only: its timings
and caches differ). They need the registry. setup.mjs makes a fresh copy (the native run changes it), with yarn's
release (from `@yarnpkg/cli-dist`) added, and prints the run.mjs command line. corepack's commands run it from the
read-only tree, as in a pod (`--with-npm`: this node's npm and corepack, with their bin links).

```sh
cd packages/host-exec
F=test/fixtures/pm
node $F/setup.mjs berry /tmp/pm-berry && node test/run.mjs --project /tmp/pm-berry $F/berry/cmds.json
  # yarn 4 PnP: install, yarn node (CommonJS and ESM through.pnp.cjs /.pnp.loader.mjs), a script, vite build, dlx
node $F/setup.mjs berry /tmp/pm-berry --node-modules && node test/run.mjs --project /tmp/pm-berry $F/berry/cmds.json
  # the same with nodeLinker node-modules (yarn-node's and esm's ".zip" checks print false, natively too)
node $F/setup.mjs yarn-ws /tmp/pm-yarn-ws && node test/run.mjs --project /tmp/pm-yarn-ws $F/yarn-ws/cmds.json
  # yarn workspaces: foreach --topological run build, workspace <name> run / node, why
node $F/setup.mjs corepack /tmp/pm-corepack && node test/run.mjs --project /tmp/pm-corepack $F/corepack/cmds.json --with-npm
  # corepack: pnpm 10 (packageManager), use pnpm 11 (download, hash check, install), its pnpm shim, yarn 4
node $F/setup.mjs corepack-pnpm12 /tmp/pm-cp12 && node test/run.mjs --project /tmp/pm-cp12 $F/corepack-pnpm12/cmds.json --with-npm
  # corepack's pnpm 12 as @pnpm/wasm (unless WEBPOD_HOST_PNPM_WASM=0): --version, install, its pnpm shims
node $F/setup.mjs pnpm-ws /tmp/pm-pnpm-ws && node test/run.mjs --project /tmp/pm-pnpm-ws $F/pnpm-ws/cmds.json --with-npm
  # pnpm 10 workspaces (corepack): -r run, --filter, -r exec; scripts through pnpm's shell-emulator (.npmrc)
node $F/setup.mjs npm-ws /tmp/pm-npm-ws && node test/run.mjs --project /tmp/pm-npm-ws $F/npm-ws/cmds.json --with-npm
  # npm workspaces: install (links), pkg get -ws, ls -ws, query
node $F/setup.mjs yarn1 /tmp/pm-yarn1 && node test/run.mjs --project /tmp/pm-yarn1 $F/yarn1/cmds.json
  # yarn 1 (classic, its npm package in.yarn1/): install, add, run, why, list; check.js: no "internet connection" or cache
  # folder warnings, a writable cache
node $F/setup.mjs yarn1 /tmp/pm-yarn1 && node test/run.mjs --project /tmp/pm-yarn1 $F/yarn1/cmds-tree.json --with-npm
  # the same yarn 1 from the read-only tree, as the images have it (--with-npm puts.yarn1 at /opt/yarn-v<version>,
  # /usr/local/bin/yarn and yarnpkg links to its bin/yarn.js, and the images' /usr/local/etc/yarnrc): its node_modules
  # and yarn.lock as native yarn 1's (tree.js)
```

corepack's cache is `COREPACK_HOME=/workspace/home/.cache/node/corepack` (the harness's `$HOME`) on both sides: remove it
natively for a cold run. Behind a TLS-inspecting egress gateway add PW_IGNORE_HTTPS_ERRORS=1; BROWSERS=chromium for one
browser.

The harness has no guest: what runs in one there (sh for npm's and pnpm's default script shell, pnpm 12's native binary,
turbo) exits 127, so it is tested in a pod (the node-fast image), with `WEBPOD_NODE_TRACE=1` for the runners and
`WEBPOD_NODE=guest` (or native node) for the control run (nx itself runs on the host, its own wasm32-wasi build:
here its targets are npm's scripts, through sh; test/fixtures/napi/nx has nx's commands for the harness):

```sh
# copies made with setup.mjs (turbo and nx have no setup: copy them), each in /workspace/<name>; COREPACK_ENABLE_DOWNLOAD_PROMPT=0
Y="node.yarn/releases/yarn-4.19.0.cjs" P="corepack pnpm"
cd berry && $Y install && $Y node esm.mjs && $Y build && $Y both && $Y dlx -q cowsay@1.6.0 hi
cd yarn-ws && $Y install && $Y workspaces foreach -A --topological run build && $Y workspace @ws/app start
cd corepack && corepack enable && pnpm --version && corepack use pnpm@11.29.0 && pnpm install --frozen-lockfile
cd corepack-pnpm12 && corepack pnpm install # pnpm 12: @pnpm/wasm on the host; WEBPOD_HOST_PNPM_WASM=0: its native binary in the guest
cd npm-ws && npm install && npm run build -ws && npm start -w @ws/app # npm's scripts: sh in the guest, their node on the host
cd pnpm-ws && $P install && $P -r run build && $P -r --config.shell-emulator=false run build # the second: sh, as npm's
cd turbo && npm install && npx turbo run build --dry=json && npx turbo run build && npx turbo run build # the second: cached
cd nx && npm install && NX_DAEMON=false npx nx run-many -t build && npx nx run-many -t build # the second: nx's wasm build has no daemon (a warning)
cd yarn1 && yarn install && yarn add is-odd@3.0.1 && yarn hello && yarn cache dir # the image's yarn 1, on the host; no warnings; ~/.cache/yarn/v6
```
