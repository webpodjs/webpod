# Package-manager fixtures

Package managers in host mode: each fixture's commands (`cmds.json`) run with run.mjs --project, natively first in the
fixture's directory, then in host mode in each browser, their stdout compared (an install's exit code only: its timings
and caches differ). They need the registry. setup.mjs makes a fresh copy (the native run changes it), with yarn's
release (from `@yarnpkg/cli-dist`) or corepack (this node's) added, and prints the run.mjs command line.

```sh
cd packages/host-exec
F=test/fixtures/pm
node $F/setup.mjs berry /tmp/pm-berry && node test/run.mjs --project /tmp/pm-berry $F/berry/cmds.json
  # yarn 4 PnP: install, yarn node (CommonJS and ESM through.pnp.cjs /.pnp.loader.mjs), a script, vite build, dlx
node $F/setup.mjs berry /tmp/pm-berry --node-modules && node test/run.mjs --project /tmp/pm-berry $F/berry/cmds.json
  # the same with nodeLinker node-modules (yarn-node's and esm's ".zip" checks print false, natively too)
node $F/setup.mjs yarn-ws /tmp/pm-yarn-ws && node test/run.mjs --project /tmp/pm-yarn-ws $F/yarn-ws/cmds.json
  # yarn workspaces: foreach --topological run build, workspace <name> run / node, why
node $F/setup.mjs corepack /tmp/pm-corepack && node test/run.mjs --project /tmp/pm-corepack $F/corepack/cmds.json
  # corepack: pnpm 10 (packageManager), use pnpm 11 (download, hash check, install), its pnpm shim, yarn 4
node $F/setup.mjs pnpm-ws /tmp/pm-pnpm-ws && node test/run.mjs --project /tmp/pm-pnpm-ws $F/pnpm-ws/cmds.json
  # pnpm 10 workspaces (corepack): -r run, --filter, -r exec; scripts through pnpm's shell-emulator (.npmrc)
node $F/setup.mjs npm-ws /tmp/pm-npm-ws && node test/run.mjs --project /tmp/pm-npm-ws $F/npm-ws/cmds.json --with-npm
  # npm workspaces: install (links), pkg get -ws, ls -ws, query
```

corepack's cache is `COREPACK_HOME=/workspace/home/.cache/node/corepack` (the harness's `$HOME`) on both sides: remove it
natively for a cold run. Behind a TLS-inspecting egress gateway add PW_IGNORE_HTTPS_ERRORS=1; BROWSERS=chromium for one
browser.

The harness has no guest: what runs in one there (sh for npm's and pnpm's default script shell, pnpm 12's native binary,
turbo, nx's native addon) exits 127, so it is tested in a pod (the node-fast image).
