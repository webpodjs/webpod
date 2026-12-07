# Host processes (experimental)

`node`, `npm` and `npx` can run in the browser's own JavaScript engine instead of in the pod's
emulated Linux: a 154-package `npm install` takes 4 to 8 s (Firefox: 8 s) instead of 2 to 10
minutes, and `vite dev` answers in 2 s and updates in 50 to 100 ms (numbers below). The pod stays
the same: host processes use its files, its network and its ports, and every other program (a
shell, `git`, a compiler) still runs in the guest. It is off by default; without `hostExec` nothing
changes.

This is an experimental feature of 0.2.0 (`hostExec`). Its API may change, and some of node is not
there yet ("Known gaps").

## What runs where

A **host process** is one dedicated Worker running Node's own JavaScript library, of the image's
node (v22.23.5), on webpod's bindings (`@webpodjs/host-exec`):

| | Host processes |
|---|---|
| Files | the guest's `/workspace`, through the FS Worker and live: what the guest writes there is visible at once, and the other way round. `$HOME` (`/root`) and `/tmp` are shared with the guest when the image declares host shares (`node-fast`, below), read-only otherwise. The rest of `/` is a read-only tree with npm's, corepack's and yarn 1's files and the image's platform files (`/etc/alpine-release`, `/etc/os-release` and OpenSSL's names in `/usr/lib`: below) (`/` lists the mounts too: `workspace`, `root`, `tmp`, `dev`), and `/dev` has `null`, `zero`, `random`, `urandom` and `tty` (the process's terminal, else ENXIO, as without a controlling terminal); a process that writes there (`corepack enable`'s links in `/usr/local/bin`) runs in the guest instead when nothing visible happened yet (no output, no file written in a share, no child, no listening socket), else it gets EROFS (npm's and yarn's commands on their global packages, `npm i -g`, start in the guest: Known gaps). With the shares that is only what writes outside `/workspace`, `$HOME` and `/tmp` (npm's cache, vite's, `tsc --incremental`'s and jest's stay on the host); an image without them (`node`) runs a process that first writes to `$HOME` or `/tmp` in the guest too |
| Network | sockets go through the pod's net Worker: the guest's routes, deny rules, CORS proxy and relay |
| Ports | the guest's port space: a host process listening on 5173 holds that port in the guest too (`curl localhost:5173` there reaches it), and previews and `pod.fetch` reach it; a host process's `localhost:<port>` reaches the guest's servers |
| Children | a node child (a script whose shebang is node, `sh -c` of one simple command that runs one or of `exec "$@"`, a `#!/bin/sh` script that only `exec`s one with its `"$@"`: yarn berry's `PATH` wrappers) is another host process (with `WEBPOD_NODE=guest` in its environment a guest one, as the shim's), a `fork()` child too, with its IPC channel, and a `worker_threads` thread a Worker of its own; `sh -c` of a script of commands joined by `&&`, `||` and `;`, with assignments, `$VAR`s, `cd`, `export`, `echo` and redirections to files (`packages/host-exec/src/host-sh.js`'s subset: npm scripts such as `tsc -b && vite build`, `NODE_ENV=production webpack`, `echo "Error: no test specified" && exit 1`) is a host process too, which starts each command as a host process's child, as busybox ash, the guest's sh, would (its words, exit codes, messages and signals: "Differences", below), unless more of its commands run in the guest than on the host or its environment has `WEBPOD_HOST_SH=0`; esbuild, rollup, lightningcss and napi-rs addons (rolldown, @tailwindcss/oxide, oxc-*, unrs-resolver, @rspack/binding,...) run as their wasm builds, TypeScript 7's tsc as @typescript/typescript-wasip1-wasm (7.1) or @webpodjs/typescript-wasip1 (7.0); a wasm program (an executable WASI module, or a tool launcher whose command is one: WASI, below) is a wasi process, a Worker without node's lib; anything else (shell scripts, `git`, native programs) runs in the guest, with its stdio, exit code and signals passed through; a program that is nowhere (not on the host, and none of its `PATH`'s paths in the guest) is ENOENT, as node's spawn reports it |
| Exit | exit codes and signals as node's; a process that meets something host mode cannot do runs again in the guest if nothing visible happened yet, else it exits with code 70 (below) |

Host processes start in two ways:

- **From the app**: `pod.spawn` and `pod.exec` of `node`, `npm` or `npx`, with a cwd under
  `/workspace` (the default) or a host share. The process's `runner` says `"host"` or `"guest"`.
- **From the guest**, with an image that has host mode (`node-fast`, below): a `node` started
  there (a terminal, an npm script, a `#!/usr/bin/env node` bin) runs on the host through the
  image's node shim, with its terminal, stdin, signals and exit code passed through.

The read-only tree also has a few of the image's own files, those that tell a program which platform it is on, so that
it takes what it would in the guest: `/etc/alpine-release`, `/etc/os-release` (a link to `/usr/lib/os-release`, as in
the image) and the names of the image's OpenSSL libraries in `/usr/lib` (`libssl.so.3`, `libcrypto.so.3`).
node-gyp-build 4.x asks `/etc/alpine-release` which libc a prebuild is for (without it host processes took glibc's),
prisma `/etc/os-release` and those names for its binary target (it took Debian's, `debian-openssl-1.1.x`, with a
warning that it found no OpenSSL). The libraries are the guest's: their names are links to `/.webpod/guest-only/...`,
which is not there, so opening one fails with ENOENT (host processes have no use for them). In the guest they are
regular files: a program that lists `/usr/lib` and then stats or opens each name without taking ENOENT (a scan of its
own, `fs.cpSync("/usr/lib",...)`) throws on the host where it does not in the guest. These files are generated
from the image (`packages/host-exec/src/guest-files.js` by `scripts/guest-files.mjs`), and the build fails when
`node-version.json` names another one (and webpod-images' release when its `node-fast/source` or `node/source` is not
`node-version.json`'s, `check-sources.mjs`): a new image needs them generated again.

## The pieces

A release has them, prebuilt for its engine and SDK (`docs/deploy.md`, "Release assets"); an app
on the default execution origin (`webpodexec.top`, below) needs none of them, it serves this
version's.

| Release asset | |
|---|---|
| `webpodjs-host-exec-<version>.tgz` | `@webpodjs/host-exec`: the host process Worker (`dist/worker.js`, with Node's lib in `node-lib.json`), and a wasm program's (`dist/wasi-worker.js`, next to it). Packed, not published to npm: `npm install` the file |
| `webpod-npm-tree-<version>.bin` | npm's tree: what host processes see at `/` besides the shares, the `node` image's own npm and corepack with their links in `/usr/local/bin`, corepack's `pnpm` and `pnpx` shims too (from 0.3.1), and its yarn 1 (`/opt/yarn-v1.22.22`, node:22-alpine's, with the images' `yarn` and `yarnpkg`, links to its `bin/yarn.js`; from 0.3.2: 13 entries, 5.3 MB more, and the images' `/usr/local/etc/yarnrc`, yarn 1's settings) (webpod-images' `images.json`'s `npmTree`, `release.json`'s up to 0.3.2; corepack from 0.3.0: 2,021 files, 11.7 MB, 0.2's 1,964 and 11.1 MB). Without it `node` runs and `npm` does not; without corepack in it, corepack and its pnpm run in the guest, and without yarn 1 (a tree before 0.3.2) the image's yarn does. Use a release's tree with its own host-exec: one before 0.3.0 cannot read the links of 0.3.0's (`npm` fails with EINVAL, readlink). Its npm keeps the packuments in its cache compressed (`$HOME/.npm`, which counts in the origin's storage quota; npm 10 fetches the full ones, nuxt's 576 MB): as zstd from 0.3.2, in every browser (115 MB; gzip where the page could not fetch `zstd.wasm`), gzipped on WebKit only in 0.3.1 (`docs/design/opfs-quota.md`), under cache keys of their own that the guest's npm does not read; `WEBPOD_NPM_PACKUMENT_GZIP=0` keeps them as npm does (`scripts/npm-patches.mjs`, appended to the tree by webpod-images' `release.sh`) |
| `webpod-image-node-fast-<version>.tar.zst` | the `node-fast` image (below): for node started in the guest, and a writable `$HOME` and `/tmp`. With the `node` image, `pod.spawn` of node, npm and npx runs on the host too |

From this repository: `npm run build -w @webpodjs/host-exec` (it downloads Node's source once,
`packages/host-exec/README.md`), webpodjs/webpod-images' `build.sh node-fast` (`ENGINE=<engine dist>` for its boot
snapshot, its README), and the tree packed from the npm, corepack and yarn of the image's node (10.9.x,
0.36.x, 1.22.22) by `packages/host-exec/test/npm-tree.mjs` (webpod-images' `release.sh` takes them from
the `node` image; from 0.4.0 the tree and the images are webpod-images' release assets):

```sh
npm pack npm@10.9.9 corepack@0.36.0 yarn@1.22.22 && tar -xzf npm-10.9.9.tgz && mkdir -p cp y
tar -xzf corepack-0.36.0.tgz -C cp && tar -xzf yarn-1.22.22.tgz -C y # y: node:22-alpine's /opt/yarn-v1.22.22
ln -s ../lib/node_modules/npm/bin/npm-cli.js npm && ln -s ../lib/node_modules/npm/bin/npx-cli.js npx
ln -s ../lib/node_modules/corepack/dist/corepack.js corepack
ln -s ../lib/node_modules/corepack/dist/pnpm.js pnpm && ln -s ../lib/node_modules/corepack/dist/pnpx.js pnpx
ln -s /opt/yarn-v1.22.22/bin/yarn.js yarn && ln -s /opt/yarn-v1.22.22/bin/yarn.js yarnpkg
node packages/host-exec/test/npm-tree.mjs package /usr/local/lib/node_modules/npm cp/package /usr/local/lib/node_modules/corepack \
  y/package /opt/yarn-v1.22.22 npm /usr/local/bin/npm npx /usr/local/bin/npx corepack /usr/local/bin/corepack \
  pnpm /usr/local/bin/pnpm pnpx /usr/local/bin/pnpx yarn /usr/local/bin/yarn yarnpkg /usr/local/bin/yarnpkg \
  webpod-images/node/add/usr/local/etc/yarnrc /usr/local/etc/yarnrc npm-tree.bin
```

## Turning it on

The page must be cross-origin isolated, as for any pod (`docs/deploy.md`, "Headers").

### With the vite plugin

```js
// vite.config.js
import webpod from "@webpodjs/vite-plugin";

export default {
  plugins: [webpod({
    engine: "./webpod/engine",
    images: { "node-fast": "./webpod/images/node-fast" },
    // npm's tree; the Worker is the installed @webpodjs/host-exec's (or dir: its dist/)
    hostExec: { tree: "./webpod/webpod-npm-tree-0.2.0.bin" },
    // vite build: where dist-exec/ will be hosted (another site than the app's), and the app's origins
    // executionOrigin: { url: "https://exec.example-sandbox.net/", hosts: ["https://app.example.com"] },
  })],
};
```

```js
// in the app
import { bootPod } from "virtual:webpod";

const pod = await bootPod({ hostExec: { node: true } });
pod.hostExec.status; // { node: "on", runners: ["node"] }
const r = await pod.exec("npm", ["install"], { cwd: "/workspace/app" });
```

The plugin serves the Worker and the tree next to the engine and turns its `executionOrigin` on:
under `vite dev` and `vite preview` the pod runs on port + 2 of the other loopback name, and `vite
build` writes `dist-exec/` for a host of its own (`docs/deploy.md`, "Execution origin").
`bootPod` fills in the Worker's and the tree's URLs, shares all of `/workspace` with host processes
(`localPaths: []`) and gives the FS Worker the image's host shares. `executionOrigin: false`, in
the plugin's options or `bootPod`'s, runs host processes in the app's page instead: only for code
you trust (below).

### With the SDK

```js
import { Pod } from "@webpodjs/sdk";

const pod = await Pod.boot({
  // No executionOrigin: Pod.defaultExecutionOrigin. Its page resolves the URLs:
  // https://webpodexec.top/webpod/v<SDK version>/sdk/exec-frame.html serves this version's engine,
  // Workers, host-exec with npm's tree, and the built-in images.
  engine: {
    manifestUrl: "../engine/engine-manifest.json",
    fs: {
      url: "../fs-worker/worker.js",
      init: {
        podId: "app",
        imageUrl: "../images/node-fast/root.erofs",
        manifestUrl: "../images/node-fast/root.erofs.wpim",
        dataSize: 2 ** 31, // bootPod's, as the boot snapshot's
        workspace: { localPaths: [] },
        shares: ["webpod-home", "webpod-tmp"],
      },
    },
    net: { url: "../net-worker/worker.js" },
    bootSnapshot: "../images/node-fast/boot/",
  },
  hostExec: { node: true, onLog: (level, text) => console.log(level, text) },
});
```

- **Where the pod runs.** With `hostExec.node` and no `executionOrigin` the pod runs in
  `Pod.defaultExecutionOrigin`. Set `executionOrigin` to your own deployment of the SDK's
  `exec-frame.html` (`docs/deploy.md`) to use that one, or to `false` to run the pod and its host
  processes in the app's page. A boot that fails says where it went and how to choose.
- **In an execution origin** the Worker is its `host-exec/worker.js` and npm's tree its
  `host-exec/tree.bin` unless `workerUrl` and `tree` say otherwise (`webpodexec.top` and the vite
  plugin's `dist-exec/` have both). Options cross as data: `workerUrl`, `tree` (a URL the frame's
  page can fetch, or an `ArrayBuffer`) and `sources` are resolved there, `onLog` stays in the app;
  `createWorker`, `preflight` and `sources: false` are refused. In the app's page
  (`executionOrigin: false`) `workerUrl` is required.
- **The whole workspace is shared**: `workspace: { localPaths: [] }` in the FS Worker's init. By
  default `node_modules` stays on the guest's data disk, where host processes would not see it;
  `status` then says so.
- **`$HOME` and `/tmp`**: `node-fast`'s host shares (`init.shares`, its `build.json`'s), without
  which its boot snapshot does not resume either. With the `node` image they are read-only to host
  processes: point `npm_config_cache` (and `TMPDIR`) into `/workspace` (`hostExec.env`).

`hostExec`'s options (`HostExecOptions` in the SDK's types has them all):

| Option | |
|---|---|
| `node` | `true`: `node`, `npm` and `npx` run on the host (default false) |
| `workerUrl` | `@webpodjs/host-exec`'s `dist/worker.js`: required with `node` in the app's page; in an execution origin, its `host-exec/worker.js` by default |
| `tree` | npm's tree at `/`: a URL or an `ArrayBuffer` (default: `tree.bin` next to the Worker, if there is one) |
| `sources` | Node's lib, fetched once and shared by the Workers (default: `node-lib.json` next to the Worker) |
| `pool` | Workers booted ahead for the next processes (default 1) |
| `poolBurst` | Workers booted ahead while processes start one right after another: when a process started within 5 s of the last finds none booted (it waits about 200 ms for one), the pool keeps this many until 5 s go by without such a miss, then ends the ones past `pool`; each idle one counts as 32 MB of what `memoryBudgetMB` leaves (default 3, 2 on phones and small devices; 0 with `pool: 0`; 0: `pool` only) |
| `maxProcesses` | host processes at once; more wait (default 8, 6 on phones and small devices) |
| `maxThreads` | their `worker_threads` threads at once; one more fails to start (default twice `maxProcesses`) |
| `memoryBudgetMB` | the memory of the processes that declare theirs (a tool's `memoryMB`): one that would take more than is left waits, first come first served, and one alone gets what it asks (default 2048, 768 on phones and small devices) |
| `memoryWaitMs` | how long such a process waits; then it exits 75 with `webpod: <command> needs <n> MB of host memory, and host processes' <budget> MB (hostExec.memoryBudgetMB) were taken for <s> s:...` (default 120000) |
| `memoryReserveMB` | memory kept besides the budget for the processes that declare at most 64 MB: one the budget has no room for starts in it (a database's client next to its server, `psql`'s 48 MB next to `postgres`' 800, which takes a phone's budget alone), and waits only once it is taken too (default 128; 0: none) |
| `env` | their environment, under each spawn's own `env` (`PATH` and `HOME=/root` by default) |
| `uid`, `gid` | the identity of the app's host processes (default 0:0) |
| `execPath`, `commands` | node's path in the image (`/usr/local/bin/node`) and the commands that run as host node (`node`, `npm`, `npx`) |
| `onLog` | `(level, text)`: what the controller reports (fallbacks, Workers that failed) |

### `pod.hostExec`

```js
pod.hostExec.status; // { node: "on" | "off" | "unavailable", reason?, runners }
pod.hostExec.on("fallback", ({ pid, argv, reason, rerun }) => console.warn(argv.join(" "), reason));
const p = pod.spawn("node", ["--inspect", "server.js"], { cwd: "/workspace/app" });
p.runner; // "guest": --inspect needs regular node (a fallback, pid null)
pod.hostExec.enabled = false; // processes started from now on run in the guest; running ones go on
```

`status.node` is `"unavailable"`, with the reason, when the page is not cross-origin isolated (or
lacks `SharedArrayBuffer` or Workers), the pod has no workspace, or the workspace keeps
`localPaths`; everything then runs in the guest. So it is in a tab of a pod whose workspace another
tab holds (`shareTabs`: that tab serves it, host sessions too, to none other) until this tab takes
the workspace over, when that one closes: then `status.node` turns `"on"` (and `enabled` to what
it was set to), and processes started from then on run on the host. A `fallback` event says that a
process meant for the host runs in the guest:

- **At its start** (`pid: null`, `rerun: false`): a node option host mode does not run with, on
  its command line or in `NODE_OPTIONS` (`--inspect*`, `--prof`, `--cpu-prof`, `--jitless`,
...), a `pty`, a `user`, a cwd outside `/workspace` and the shares, or `WEBPOD_NODE: "guest"`
  in its `env`.
- **While it runs**, when it does what host mode cannot (a native addon without a wasm build, an
  API not there yet): with nothing visible done yet (no output, file change, child or socket) it
  runs again in the guest from the start, stdin replayed (`rerun: true`); otherwise it ends with
  exit code 70 and `webpod: <reason>; this program needs regular node (WEBPOD_NODE=guest)` on
  stderr (`rerun: false`).

## The `node-fast` image

`node-fast` is the `node` image (the same `node:22-alpine`) with host mode: a `node` started
anywhere in the guest runs on the host when the pod has `hostExec: { node: true }`, and in the
guest otherwise. Without `hostExec` it behaves as `node` (`webpod-images/README.md`).

| Path | |
|---|---|
| `/usr/local/sbin/node` | the node shim, first in `PATH`: hands the process to the host (`docs/design/agent-protocol.md`, "Host mode") |
| `/usr/libexec/webpod/node` | the guest's node, which the shim runs for what stays in the guest |
| `/usr/local/bin/node` | node's binary: a script that names it runs in the guest |
| `/usr/local/bin/yarn`, `yarnpkg` | links to yarn 1's `bin/yarn.js` (`/opt/yarn-v1.22.22`, in the host's tree too), as npm and corepack link a package manager's bin: node:22-alpine links `yarn` to yarn's sh launcher, which forks five times in the guest before its node starts (0.5 to 2.7 s more for a `yarn --version` of 0.6 s on the host); `node` has them too |
| `/usr/local/etc/yarnrc` | yarn 1's settings (`disable-self-update-check true`): no check of its latest version on a terminal, which threw (yarnpkg.com sends no CORS headers), in the host's tree too; yarn 2 and later do not read it, where a `YARN_` variable of yarn 1's in the environment failed them (a project's `yarnPath`, which yarn 1 hands its commands to); `node` has it too |
| `/etc/webpod/host-exec.json` | the image's fallback table |

The shim runs the guest's node, in place of itself, when `WEBPOD_NODE=guest` is set
(`WEBPOD_NODE=guest npm test`), when the process has an IPC channel (forked by the guest's node)
or a socket above fd 2 (stdio pipes above 2 of a guest parent's spawn, which host processes do not get),
a node option host mode does not know (on its command line or in `NODE_OPTIONS`), no script (the
REPL, a script on stdin; `--version`, `--help` and `--completion-bash` print on the host, as node's
do; `node --test` runs node:test's runner there, its test files as host children), a cwd or a script
outside what host processes see (a script the read-only tree has as a link, `/usr/local/bin/yarn`, is what the
guest's link leads to: corepack's shim after `corepack enable`), a script a fallback table lists, npm's and
yarn's commands on their global packages (Known gaps), and when the pod has no host mode. `WEBPOD_NODE_TRACE=1`
prints why.

**Host shares.** `node-fast` declares `webpod-home` and `webpod-tmp` (`webpod-images/node-fast/shares`, its
`build.json`'s `shares`): with `hostExec`, the guest and host processes mount them at `/root` and
`/tmp`, so both see the same files there (npm's cache in `~/.npm`). `/root` is kept in OPFS (per
pod); `/tmp` is in memory, at most 512 MiB, and goes with the page; the guest's `/tmp` is then this
share too, slower than tmpfs for programs that make many temporary files. Without `hostExec` the
guest's `/root` and `/tmp` are as in `node` (`packages/fs-worker/README.md`, "Host shares").

### Fallback tables

A node program that host mode runs wrongly can be sent to the guest by name, in three tables, each
`{ "guest": [pattern,...] }`. The shim reads them for node started in the guest, and host
processes for the node children they start (`npm test`, `npx vitest`):

| Table | Written by |
|---|---|
| `/etc/webpod/host-exec.json` | the image: `**/node-gyp/**` (native builds), the node workers of a guest next's turbopack (`**/.next/build/chunks/**`, `**/.next/dev/build/chunks/**`) and what host mode does not run yet, each with its reason in `webpod-images/README.md` |
| `/workspace/.webpod/host-exec.json` | the project |
| `$HOME/.cache/webpod/host-exec-fallback.json` | the SDK: a program the shim started that fell back at run time is added (the package its script's real path is in, so `node_modules/.bin/<name>` by its package, else that path), and runs in the guest from then on; not one of an install script (`npm_lifecycle_event`), which runs a helper many packages share (node-gyp-build's test, prebuild-install) for one package's addon, nor corepack, whose `enable` falls back (it writes the image's `/usr/local/bin`) while the package managers it runs, its pnpm and yarn shims, run on the host |

A package name (`next`, `@scope/name`) matches the scripts in that package (`node_modules/<name>/`),
a name without `/` also the script's file name without its extension (`build` for
`tools/build.mjs`), and any other pattern with a `/` is a glob on the script's real path (`*` within
a path segment, `**` across). For example:

```json
{ "guest": ["prisma", "@my-org/codegen", "/workspace/scripts/**"] }
```

`pod.spawn` of node itself does not read them: give it `WEBPOD_NODE: "guest"` in its `env` (its
children inherit it).

### Package redirects

A package whose work is done by a native executable host mode cannot run, and that has a
JavaScript twin of the same version with the same API, loads as that twin. The table is
`REDIRECT` in `packages/host-exec/src/substitutes.js`, entries `{ name, use }`:

| Package | Loads as | Why |
|---|---|---|
| `sass-embedded` | `sass` | its compiler is Dart Sass on the Dart VM, a native program it speaks to over stdio (in the guest, minutes); `sass` is the same Dart Sass compiled to JavaScript, with the same JS API and version numbers |

A `require` or `import` of the bare name (`sass-embedded`), and a path another resolver found to
one of its entry points (its `main` and `"."` export targets: vite resolves preprocessors itself),
resolve to the twin's own entry instead (its `exports`, with node's conditions). The twin must be
the version of the package installed: the one npm installed where node finds it from the package's
directory (sass-embedded's lockfiles often have it), else the same version fetched from the npm
registry with its dependencies into `/workspace/.webpod/cache/npm-wasm`. Without either, the
package loads as it is (sass-embedded then runs its compiler in the guest). Other subpaths
(`sass-embedded/package.json`) are not redirected; with module hooks registered (tsx), only the bare
name is.

An entry belongs here only when the twin is a drop-in replacement for what programs use of the
package at every version (the same exports and behaviour, versions published together), and the
package cannot run on the host otherwise. Add it with a case like `redirect-package` in
`packages/host-exec/test/cases.js` and a project in `test/fixtures/redirect/` whose output is
compared with native's.

### Package adjustments

A few packages need to be started a little differently to stay on the host. Host mode does it when a
process's main script is the package's, by its real path (so `npm run dev`, `npx next` and
`node_modules/.bin/next` too), and says so on stderr; `WEBPOD_COMPAT=0` in the process's environment
turns it off. The table is `PACKAGE_COMPAT` in `packages/host-exec/src/compat.js`:

| Package | What host mode does |
|---|---|
| `next` 16 and later | `next dev` and `next build` (and `next` alone or with a directory, which is dev) get `--webpack`, unless a bundler was chosen (`--turbopack`, `--turbo`, `--webpack`, `TURBOPACK`, `NEXT_RSPACK`): Turbopack, 16's default, has no WebAssembly build. For Turbopack, run next in the guest (`WEBPOD_NODE=guest`) |
| `next` | with `@next/swc-wasm-nodejs` installed (in next's `node_modules` or the project's), `NEXT_TEST_WASM_DIR` names it: next's own fallback to SWC's wasm build looks for it relative to the cwd, misses it and downloads it with npm, in the guest |
| `next` | `next dev --experimental-https` without `--experimental-https-key` and `-cert` gets a self-signed certificate for `localhost`, `127.0.0.1` and `::1` (EC P-256, valid 825 days), made once where mkcert's would be (`certificates/localhost-key.pem`, `localhost.pem`; a pair already there is used): next's own is mkcert's, which it downloads from GitHub (through the CORS proxy only) and runs in the guest, else it serves http. Previews reach it as any host TLS server; a client in the pod trusts it with `ca` or `NODE_EXTRA_CA_CERTS`, as mkcert's |
| `next` 16 and later | a project whose `next.config` gives Turbopack loaders (`turbopack.rules`, `experimental.turbo.rules`; create-next-app 16's tailwind) would build with webpack without them, its CSS as written and no error. Webpack gets them as rules of its own: a preload in `NODE_OPTIONS` (`/workspace/.webpod/cache/npm-wasm/next-turbopack-rules.cjs`, in next and its build workers) gives the config next normalizes a `webpack` function that runs the project's, then puts each glob's loaders first, `enforce: "pre"` (they get the file as written, before next's css-loader and postcss-loader; a Turbopack loader is a webpack loader), matched by `resource` (a rule whose `test` or `include` matches `.css` makes next turn its own CSS off). A glob without `/` matches the file's name, one with it its path. A rule with a `condition`, or whose `as` is another type of file (`@svgr/webpack`'s `*.svg` as `*.js`), cannot be one: next dev and next build then run in the guest, with Turbopack, as the host process's child (`/workspace/.webpod/cache/npm-wasm/guest-run.cjs`, `WEBPOD_NODE=guest`), and `webpod:` says so on stderr, unless webpack has what they do: tailwind's loader with a PostCSS config (`postcss.config.mjs` with `@tailwindcss/postcss`; then it is not given to webpack either), other loaders with next.config's own `webpack` (then they are not given). `@tailwindcss/turbopack` without rules or a PostCSS config sends next to the guest too. The checks read next.config's text (it is not run): a project they misjudge runs in the guest, slower; `--webpack` (or another bundler chosen) keeps next on the host, without the rules, as natively |
| `expo` (the CLI) | `expo start` (and `expo` alone) without `EXPO_UNSTABLE_BONJOUR` or `CI` gets `EXPO_UNSTABLE_BONJOUR=0`: its dev server announces itself on the LAN over mDNS (Bonjour, `dnssd-advertise`), with a UDP multicast socket, which host processes do not have (their UDP is the pod's loopback's: the process failed) |
| `prisma` (the CLI) and `@prisma/engines`' postinstall | without `PRISMA_SCHEMA_ENGINE_BINARY` (or the deprecated `PRISMA_MIGRATION_ENGINE_BINARY`), that variable names webpod's schema engine, a node script in `/workspace/.webpod/cache/npm-wasm`, and a binary installed in `@prisma/engines` is not used: before `generate`, `validate`, `format`, `db`, `migrate`, `version` and `init`, prisma makes sure the binary is there, else downloads it from binaries.prisma.sh (no CORS headers: it fails), and so does the postinstall (it then downloads nothing). prisma takes the pod for what the guest is, Alpine with OpenSSL 3 (`linux-musl-openssl-3.0.x`: the image's `/etc/os-release` and its OpenSSL libraries' names, "What runs where"), as in the guest. The script is the binary's command line and JSON-RPC on the engine's official wasm build (`@prisma/schema-engine-wasm`, the engines' version) and prisma's SQLite driver adapter (`@prisma/adapter-better-sqlite3`, the CLI's), better-sqlite3's part of it on `node:sqlite`, both fetched into the cache on first use: on SQLite, `db push`, `db pull`, `db execute` and `migrate` (`dev`, `deploy`, `reset`, `status`, `diff`, `resolve`) do what they do with the binary, except that the engine does not keep the database locked while it runs. Other providers get an error saying so (no driver for them here). The client at run time uses the app's driver adapter: `@prisma/adapter-better-sqlite3`'s better-sqlite3 runs on host mode's SQLite (Native addons, below) |
| `yarn` 1 (classic) | without `YARN_CACHE_FOLDER`, `YARN_PREFERRED_CACHE_FOLDER`, `XDG_CACHE_HOME` or `--cache-folder`, `YARN_PREFERRED_CACHE_FOLDER` is `$HOME/.cache/yarn` (silently): yarn's cache for root is `/usr/local/share/.cache/yarn`, which host processes cannot write (the read-only tree), so it skipped it with a warning for `/tmp/.yarn-cache-0`; a `.yarnrc`'s `cache-folder` still wins. In the guest yarn keeps its own. Not when yarn 1 hands its command to a `yarnPath` (`.yarnrc.yml`'s `yarnPath`, `.yarnrc`'s `yarn-path`, in the cwd's directories or `$HOME`; `YARN_IGNORE_PATH` unset): that yarn has yarn 1's environment, and yarn 2 and later fail on a `YARN_` variable that is none of their settings (`Usage Error: Unrecognized or legacy configuration settings found`). A `yarnPath` that is yarn 1, a release the project keeps whose name has its version (`yarn policies set-version`'s `.yarn/releases/yarn-1.22.19.cjs`), gets it itself: yarn 1 starts it with `YARN_IGNORE_PATH=1` (from 0.3.3). On a terminal an install asks yarnpkg.com for yarn's latest version, which sends no CORS headers (the net Worker's 502), and yarn threw after its four tries, exit 1 about 12 s in: not compat's, the `node` and `node-fast` images turn the check off in yarn 1's own settings, `/usr/local/etc/yarnrc`, which the tree has too (yarn 1 reads `<prefix>/etc/yarnrc`, the prefix node's: `/usr/local` with the default `execPath`; yarn 2 and later do not). Not in the environment, as 0.3.2-rc.2's images had it (`YARN_DISABLE_SELF_UPDATE_CHECK=true`): yarn 2 and later failed on it |

One is of a child's. npm 10 and 11 run npm's default install script of a node-gyp package, `node-gyp
rebuild`, for one whose package.json says `"gypfile": false` when they install from a lockfile, whose
entries do not keep the field (without a lockfile npm skips it;
https://github.com/npm/cli/issues/9837): better-sqlite3 13, whose builds are in its package, is one.
node-gyp needs Python and make, which the guest has not. A host process's `sh -c "node-gyp rebuild"`
for npm's install event (`npm_lifecycle_event`, `npm_lifecycle_script`) in such a package's directory
(a `binding.gyp`, no install or preinstall script) exits 0 at once instead (`route` in
`packages/host-exec/src/spawn-route.js`; `WEBPOD_COMPAT=0` in its environment: not).

Another is an install test. node-gyp-build's `node-gyp-build-test` and node-gyp-build-optional-packages'
`node-gyp-build-optional-packages-test` (the install scripts of bufferutil, utf-8-validate, msgpackr-extract,...)
only load the prebuild their package picks for the platform, to see that it loads: an addon with no substitute,
which sent the test to the guest, a guest node for each such package an install runs. When the prebuild the guest's
node picks (node-gyp-build's own choice for the guest's libc, musl: node-gyp-build 4.x asks `/etc/alpine-release`,
which host processes have not) is one it loads, as the file says (an x86-64 N-API shared object that needs no library
and no symbol the guest has not: `packages/host-exec/src/guest-elf.js`), the test passes on the host, on a stand-in
for the addon's exports, as it does in the guest; otherwise, and for a package's own test (`prebuild.test`), it runs
in the guest as before. What the guest has is a table generated from the image's files (`src/guest-abi.js` by
`scripts/guest-abi.mjs`: musl's exports, node's N-API, libstdc++'s and libgcc_s's exports as 32-bit hashes). It goes
with the image, which it names: the build fails when `node-version.json` names another one (and webpod-images'
release when its `node-fast/source` or `node/source` is not `node-version.json`'s), so another image (a node 24 one) needs it generated again. A table older than the image would say no more often
(what the image added is not in it), never wrongly yes, unless the image dropped something the table has: a musl or
libstdc++ older than the table's, or musl's removal of names (its LFS64 ones in 1.2.4, which its loader still maps).

## Tools (wpm)

How to use them, and each package's commands and limits: `docs/tools.md`. This section is how they work.

Command-line tools built for WebAssembly (git, ripgrep, jq, sqlite3, pandoc,...) install as **tool
packages**: npm packages whose `package.json` has a `webpod` field, the manifest. `wpm` installs them
from the npm registry into `$HOME/.webpod`, with a launcher per command in `$HOME/.webpod/bin`. A
launcher is a node script: the guest's shell runs it through the node shim, so a tool's wasm runs on the
host (on webpod's WASI, its compiled Module shared by the page's processes) and a host process's
children find it on `PATH` as well. Without host mode the guest's node runs the same launcher, on its own
WASI, unless a native program of the same name comes later on `PATH` (the image's own `git`): that one
runs instead. wpm is `@webpodjs/host-exec`'s `dist/wpm/` (`src/tools/`); the `node` and `node-fast`
images carry it at `/usr/local/lib/node_modules/@webpodjs/wpm` (`/usr/local/bin/wpm`), npm's tree too,
and their `PATH` has `/root/.webpod/bin` after the node shim, before the image's own programs, and
`/root/.webpod/bin-low` after them (`webpod-images/<name>/env`), as host processes' default `PATH`. Images without node (`base`, `python`) have
no tools. On the host a wasix-lite tool's wasm does not run in its launcher's process (node's WASI is preview 1's): the
launcher starts it as its child, which the route takes to the light WASI runner, with its terminal (Terminal, above),
passes it the signals it gets (SIGINT, SIGTERM, SIGHUP, SIGQUIT, SIGUSR1, SIGUSR2: Ctrl-C to python3.15's REPL) and
ends as it does.

```sh
wpm install git # @webpodjs/tool-git: what.webpod/tools.json pins, else its latest version
wpm install git@2.52.0-wp.1 rg # a version (or a dist-tag); @scope/name and npm:<name> as they are
wpm install ./tool.tgz # a tarball
wpm install # what the nearest.webpod/tools.json pins
wpm install --save jq # and pin it there
wpm install coreutils --commands sha256sum,sort # only these commands get launchers
wpm list | wpm which git | wpm remove git # --json: machine-readable output
```

`git` stands for `@webpodjs/tool-git`, webpod's own build (`rg` for `@webpodjs/tool-ripgrep`, `sqlite3`
for `@webpodjs/tool-sqlite`); a few packages without a manifest
(`pandoc-wasm`, `@yowasp/clang`) are known to wpm by a recipe. Several versions of a package can be
installed; the last one installed is each of its commands' default.

### The manifest

```json
{
  "name": "@webpodjs/tool-coreutils", "version": "0.13.0-wp.1", "license": "MIT",
  "webpod": {
    "abi": "wasip1",
    "commands": {
      "ls": { "wasm": "bin/coreutils.wasm", "argv0": "ls" },
      "git": { "wasm": "bin/git.wasm", "env": { "GIT_EXEC_PATH": "${pkg}/libexec" } },
      "pandoc": { "wasm": "bin/pandoc.wasm", "cwd": "argv" },
      "psql": { "abi": "node", "main": "bin/psql.cjs", "needs": { "stdin": true } }
    },
    "needs": { "stdin": false, "net": false, "spawn": false, "threads": false },
    "guest": ["--paginate"],
    "source": "https://example.org/coreutils-0.13.0.tar.gz"
  }
}
```

A command's fields override the package's:

| Field | |
|---|---|
| `abi` | `wasip1`: `wasm` runs on WASI preview 1; `node`: `main` runs as a node program; `wasix-lite`: the WASIX subset host mode runs (`docs/design/wasix-lite.md`: file descriptors, pipes, signals; processes: `posix_spawn`, `waitpid`), on the light WASI runner, with `needs` up to `stdin`, `spawn` and `net` (sockets); a process the guest's shell started runs the launcher again as its child for that; in the guest such a command exits 126 |
| `wasm`, `main` | a file of the package |
| `args` | arguments before the user's |
| `argv0` | the program's `argv[0]` (multicall binaries; `${pkg}/bin/git` for a program that finds its files from it); the command's name by default |
| `env` | variables added; `${pkg}` (the package's directory), `${cwd}` and `${home}` are replaced (in `args` and `argv0` too) |
| `cwd` | WASI preview 1 has no working directory: `chdir` (default) sets `PWD` for a build that links webpod's `crt-cwd.o` (it changes to `$PWD` before `main`); `argv` makes the arguments that name existing files absolute (third-party builds); `none` |
| `needs` | what the program needs of the host: `stdin`, `net`, `spawn`, `threads` (of a wasm program: the host's WASI gives them or not; a `node` program has node's own), `jspi` (JS Promise Integration: Pyodide); when the host cannot give one, the command runs in the guest from the start (`jspi`: it exits 126, the guest's node has none) |
| `guest` | when the command runs in the guest: a list of arguments (one ending with `=` matches by its prefix), or `{ args, subcommands, options }`: `subcommands` match the first argument that is no option, past the values of `options` (`{ "subcommands": ["clone", "push"], "options": ["-C", "-c"] }`: `git -C x push` runs in the guest, `git log push` does not), and `subcommandArgs` arguments of one subcommand only (`{ "commit": ["-S", "--gpg-sign="] }`: `git commit -S`, not `git log -S`) |
| `guestRun` | what runs it in the guest: `wasm` (default: the guest's node runs the same wasm, unless a program of that name comes later on `PATH`), `path`: only such a program (the image's or apk's `git`), else it exits 127, for a program whose wasm the guest's WASI does no better than the host's; `none`: only such a program, else it exits 126 (CPython: the guest node's WASI crashes on it) |
| `memoryMB` | the memory the program holds, in MB (Pyodide: 220): on the host it starts once `hostExec.memoryBudgetMB` has room for it, or `hostExec.memoryReserveMB` for one of at most 64 (below); none: a node process's, which only `maxProcesses` counts |
| `shadow` | `false`: the command comes after the image's own programs on `PATH` (`$HOME/.webpod/bin-low`), for what a system has already (coreutils' `ls`, `cat`: the guest's see the guest's `/proc` and `/etc`); `wpm install --shadow` puts it before them anyway |
| `source` | the program's source (GPL-licensed programs: required); `wpm list` shows it |

A wasm program sees `/` (the process's files: the host's or the guest's) and nothing else. Commands
are named `[a-z0-9][a-z0-9._+-]*`; `node`, `npm`, `npx`, `corepack`, `pnpm`, `yarn`, `wpm` and the
shells are not a tool's, and a command another package has is taken only with `--force`.

### Files

| Path | |
|---|---|
| `$HOME/.webpod/pkgs/<name>@<version>/` | an installed package (`webpod.json`: a recipe's manifest) |
| `$HOME/.webpod/bin/<command>` | its launcher: `#!/usr/bin/env node`, then `// webpod:tool <package dir> <command>` (spawn-route reads it) |
| `$HOME/.webpod/bin-low/<command>` | the launcher of a `"shadow": false` command |
| `$HOME/.webpod/state.json` | what is installed, and each command's default version |
| `.webpod/tools.json` | a project's pins (below) |

`WPM_HOME` replaces `$HOME/.webpod`. With `node-fast` and `hostExec`, `$HOME` is a host share kept
in OPFS per pod: the guest and host processes see the same tools, a pod booted without `hostExec` has
another `/root` (its data disk) and none of them, and each new pod downloads its own. The `node` image
has no host shares: its `$HOME` is read-only to host processes, so wpm runs in the guest, where its
packages are (a host process's wpm too: `pod.tools`, the guest shell's `wpm`), and the tools it installs
run there as without host mode.

### A project's tools

`.webpod/tools.json` pins versions for the directory it is in and those below:

```json
{ "tools": { "git": { "version": "2.52.0-wp.1", "integrity": "sha512-..." } } }
```

A command of a package pinned there runs that version; when it is not installed, the command exits 127
and says `wpm install` (which installs what the file pins, each tarball checked against its
`integrity`). `wpm install git` there installs the pinned version too, `git@latest` the registry's
latest. A pin chooses among the versions of the package that has the command: it cannot make
`git` another package's.

### From the app

`pod.tools` runs wpm in the pod (on the host with `hostExec`, else by the guest's node), in
`/workspace` unless `cwd` says otherwise:

```js
await pod.tools.install(["git", "rg"]); // ToolPackage[]: name, version, integrity, abi, commands
await pod.tools.install([], { cwd: "/workspace/app" }); // what its.webpod/tools.json pins
await pod.tools.which("git"); // { command, launcher, package, version, abi, file, installed, pinnedBy? }
await pod.tools.list();
await pod.tools.remove("rg");
```

### An image's tools

An image can name tool packages its pods get, by version and integrity: `webpod-images/<name>/tools`, a
JSON list of `{ name, version, integrity, commands }` (`wpm install --json` prints them), becomes its
build.json `tools` (`webpod-build build --tools`). The Vite plugin's `bootPod` passes them as
`Pod.boot`'s `tools`, which only writes their launchers (`pod.tools.register`, `wpm install --lazy`):
a tool is downloaded the first time it runs, checked against its integrity. Without the network that
first run exits 69 with `<command>: <package> is not downloaded yet, and downloading it failed (it
needs the network)`; an app that must work offline downloads them after boot with
`pod.tools.install(tools)`.

### Security

wpm runs in the pod: its requests are a host process's (through the net Worker, under the pod's
routes and deny rules) or the guest's, to `npm_config_registry` (npm's registry by default). A
tarball's sha512 `integrity` is checked against the registry's, and against the pin's when there is
one; no package script runs (a third-party package's dependencies are installed without theirs); a
package unpacks to files and directories under its own directory, at most `WPM_MAX_SIZE` bytes (1
GiB, its gzip stream too). A package's name and version (a tarball's, a pin's, a lazy tool's) must be
npm's and semver's, or wpm refuses it: none names a directory outside `pkgs/`. A tool's wasm has the files and stdio of its process, no more.

## Security

What host processes run is the code `npm install` brings, install scripts included: arbitrary
JavaScript, in Workers of whatever origin hosts them. In the app's page they would have its
privileges: its OPFS and IndexedDB, same-origin requests with its cookies. So:

- **A pod with host processes runs in an execution origin by default**: a cross-origin,
  cross-origin isolated iframe on a site of its own (`docs/deploy.md`, "Execution origin").
  Nothing there can read the app's storage, cookies or DOM, and neither the guest's nor the host
  processes' requests may reach the app's origin. Its storage is partitioned by the embedding site
  (WebKit gives it a tenth of the quota).
- **Host process Workers may send no request**: their scripts are served with
  `Content-Security-Policy: default-src 'self'; script-src 'self' blob: 'unsafe-eval'
  'wasm-unsafe-eval'; connect-src 'none'`, so `fetch`, `WebSocket`, `XMLHttpRequest` and
  `EventSource` are blocked whatever npm's code does; their sockets go through the net Worker,
  under its routes and deny rules.
- **`executionOrigin: false`** runs them in the app's page, with the app's privileges: only for
  code you trust (your own scripts, a locked set of dependencies).
- **Where host mode does no TLS, the plaintext stays in the browser.** Host processes do no TLS
  themselves. Their HTTPS to the network goes out through the browser's `fetch()`, which checks
  the certificate, and TLS whose bytes would have to cross the network as they are (a relay route,
  STARTTLS, TLS that does not carry HTTP) is refused. Their TLS servers take plaintext: every
  connection a host process's listener gets comes from inside the browser (the page's previews
  and `pod.fetch` over MessagePorts, the guest and the pods of its LAN, other host processes),
  never from the network, so the page's own channel (HTTPS to the app or the preview origin) is
  what protects it. A host client's TLS to the pod's localhost is plaintext only to a host
  process's TLS server, the end of that TLS; to any other server there (a proxy, a port
  forwarder, which would pass it on to the network) it is refused.
- **Deploy the execution origin first.** `webpodexec.top` serves each SDK version under its own
  path; your own execution origin is deployed before the app whose SDK or build names it
  (`docs/deploy.md`, "Hosting it"; `docs/contributing/release.md`): until then its pods fail to boot with
  `ENGINE_UNAVAILABLE`.

## Differences from node in the guest

| | Host processes |
|---|---|
| Process tree | one the app or another host process started has a pid of 32768 or more, which no guest process has (`ps` does not list it); one the shim started has the shim's pid; when a host process ends, its children end with it, but for detached ones (`detached: true`), which go on until they exit, are killed or the pod ends; a guest child's signals (a kill, its parent's end) reach its process group, what it started too |
| Signals | a process the shim started gets its signals (Ctrl-C, `kill` in the guest): its handlers run; so does a host process's node child for a signal it has a handler for (`child.kill()`: watch mode's SIGTERM, a server's graceful stop); the app's host processes (`p.kill()`) and the other node children of host processes end at any signal, as by the signal's default action, but SIGPIPE, which node ignores (a handler for it gets it); SIGSTOP and SIGTSTP do not stop them; `process.kill` of another pid answers as kill(2) (ESRCH for none, `kill(pid, 0)` checks), and reaches the guest's processes with the process's uid. A handler runs in the event loop, so a read of stdin that waits goes on, as node's (libuv restarts it); one that asked for its signal word (below) has such a read end with `EINTR` instead (Pyodide's `input()` and `>>>` take Ctrl-C so). A wasix-lite tool's launcher passes the signals it gets to its command (wpm's, below: Ctrl-C to python3.15's REPL is its KeyboardInterrupt) |
| Terminal | a process the shim started on a terminal has it at its fds 0 to 2 (`isTTY`, the size and its changes, raw mode); so do its children, node and wasm ones, at the fds they inherit (`stdio: "inherit"`, or `{ fd }` of one that is the terminal: a node child's `isTTY`, python3.15's REPL), their raw mode the terminal's (the agent restores it when the shim's process ends), not where they have a pipe or nothing; the guest's children have pipes. The app's host processes have no TTY (`pty` runs in the guest): start interactive CLIs (`npm init`) from a terminal in the guest |
| Environment | the app's host processes get `PATH`, `HOME`, `hostExec.env` and the spawn's `env`, not the image's environment |
| `NODE_OPTIONS` | read as node reads it (a double-quoted value with spaces is one word; it ends at a word that is no option, the rest ignored): its `--require` and `--import` preloads run before the command line's, its other options hold unless the command line sets them, and an option node does not allow there (`-e`, `-p`,...) exits 9 with node's message. One host mode does not run with (`--inspect`,...) runs the process in the guest, as on the command line. The guest node's preload (`--require=/usr/libexec/webpod/node-flags.cjs`, the images' V8 tiers), which tools pass on from a guest node's `process.execArgv`, is not loaded on the host, here or on the command line |
| `/proc`, `os` | no `/proc/self` of their own; `os.networkInterfaces()` is the guest's: loopback (IPv4) and, when the pod has a network, `eth0` with the address the net Worker's DHCP gives the guest (192.168.127.2/24, on a page LAN its link's.2), so a tool's "am I online" check sees one (yarn 1's); `os.cpus()` and `os.availableParallelism()` are the device's cores, at most `maxProcesses` − 2 and half of `maxThreads` (worker pools sized by them, jest-worker's or piscina's, fit in the limits); memory figures are estimates |
| File system | the same files; `fs.watch` reports the FS Worker's change events (the guest's, the page's and other processes' changes too) as inotify would, a watched file another is renamed over (`sed -i`) as gone; node's recursive watch on Linux (a watch per file) then no longer sees later changes of it, as in node; each mount (`/workspace`, `/root`, `/tmp`) has an `st_dev` of its own, as in the guest, but not the guest's number (0x9f9, 0x9fa,... in the mounts' order; the inode numbers are the guest's) |
| Locks | `flock` excludes between guest processes, not between the guest and host processes; SQLite's locks (node:sqlite, better-sqlite3) are `<db>.lock` symlinks to their owner on the host, taken over when it is gone (Known gaps), which the guest's SQLite (fcntl locks) neither takes nor sees: a database written from guest and host processes at once is not protected. lmdb's write lock is a symlink `data.webpod.mdb.lock` to its owner (pid, thread, the page's session), taken over when the owner is gone (another session's, a process's that is not running, a thread's that ended) by one of the writers waiting; a guest's native lmdb has its own files (`data.mdb`, `lock.mdb`): host and guest processes do not see each other's data |
| IPC | `fork()` and `stdio: "ipc"` between host processes, `json` and `advanced` serialization; no handles (`send(message, socket)`); a child with a channel that would run in the guest makes its parent fall back |
| Pipes | between processes a pipe holds 1 MB before its writer waits, as a full pipe's writer waits on Linux (node writes to a pipe synchronously there): a child's stdout and stderr (until its parent's stream takes them: a paused one does not), its stdin and fds 3 and up, a guest child's output to a host parent; a Linux pipe holds 64 KB, so a parent that waits for its child's exit before it reads gets up to 1 MB of its output here. The guest shim's processes wait for the guest's reader as a pipe's writer; a process the app started (`pod.spawn`, `pod.exec`) for the app's reader as a guest one does, never while nothing reads the stream (the last `outputBuffer` bytes kept: the SDK README's "Output") |
| Stdio above 2 | `spawn`'s `stdio` at fds 3 and up between host processes: `'pipe'` (both ways, as libuv's socketpair: the child reads and writes it with fs, `fs.createReadStream(null, { fd })`, or a `net.Socket({ fd })`, the parent with `child.stdio[n]`; thread-loader's workers, vue-cli's build), `'ignore'`, and `'inherit'`, an fd number or a stream of the process's own stdio or of such an fd its parent gave it (at fd 1 or 2 too, in `spawnSync` as well: `["ignore", "inherit", 1]`, 2>&1's, what the child writes there going out at the parent's fd 1, in its order); another fd there (a file's) is unsupported, and so is any of them to a child that would run in the guest, or in `spawnSync`: the parent falls back |
| Stdio of files | `spawn` and `spawnSync`'s `stdio` at fds 0 to 2 of a file's fd (an fd number or a stream on it: `fs.openSync("out.log", "a")`): the parent writes what the child writes there into the file at the fd's offset, O_APPEND as the fd is (the parent's own writes before and after it and other children's at the same fd by turns, at that offset; also once the parent closed its fd), and feeds the child's stdin from the file, from the fd's offset on (`spawnSync`'s `input` is not used then, as node's), the offset then where a host child stopped reading (what it left in its pipe is not read), a guest child's where the feed got to (the file's end once the child took it all, up to the pipe's 1 MB past what it read); the child sees a pipe there, not the file (`fs.fstatSync(1).isFile()` is false), and a child in the guest writes its stdout and stderr through two pipes (at one fd each in its order, not in the order between them). A detached child (`detached: true`, node's docs' long-running process with `["ignore", out, err]`) opens the files again itself, at the parent's offset and O_APPEND as the fd, so it goes on writing them once its parent is gone (its fds 0 to 2 are those files then, `process.stdout` a SyncWriteStream), but what it writes no longer moves the parent's offset (a parent that writes the same fd meanwhile without O_APPEND writes over it); a detached child that would run in the guest or as wasm makes its parent fall back. `/dev/null`'s fd is `"ignore"`; another fd (a directory's, another device's) is unsupported: the parent falls back |
| Servers | `listen` on node's addresses (`127.0.0.1`, `0.0.0.0`, `::`, `::1`, a name; none: `::`) and port 0 (a free port, which `server.address()` has), with `EADDRINUSE` as node has it against another host process, the same process and the guest's programs; the guest, other host processes, `pod.fetch`, `pod.net.connect` and previews reach a server on the pod's localhost (the guest at its own address too when it listens on `0.0.0.0` or `::`), half-open connections (`allowHalfOpen`) as node has them. The guest's kernel has no IPv6: `::` and `::1` are held there as `0.0.0.0` and `127.0.0.1`, which its programs reach; host processes resolve `localhost` to `127.0.0.1`. A connection's local end is the address it came to (an unspecified one's loopback, `::ffff:127.0.0.1` on `::`), its peer that family's loopback on a port of the ephemeral range, whoever made it (Known gaps) |
| TLS servers | `https`, `tls` and `http2`'s secure server (with `allowHTTP1`, as vite's) take their connections as they come, plaintext, as TLS sockets with the handshake done (`encrypted`, ALPN `http/1.1` when the server offers it): the page's (previews, pod.fetch, whose channel is what protects them) and host clients' of the pod's localhost, whose TLS is plaintext too and goes to such a server only ("Security"). Such a client checks the server's certificate as node does: `authorized`, `rejectUnauthorized` and `getPeerCertificate()` are the same as native node's for the chain the server was given (Known gaps). No HTTP/2 (an h2-only server answers HTTP/1.1 as node does), no SNI; no client has a certificate, so a server that requests one sees none (`authorized` false, `UNABLE_TO_GET_ISSUER_CERT`) and one that requires one fails each handshake (`tlsClientError`); a client in the guest that does TLS itself gets a failed handshake too, and a host process cannot do TLS to a server in the guest's localhost |
| `sh -c` | a script of host-sh.js's subset on the host (Children, above) runs as the guest's sh would run it, but: a command's output redirected to a file reaches it through a pipe (the command sees a pipe there, not the file; `> f 2>&1`: two pipes, each in its order); the script holds a host process (node's lib: about 48 MB, Performance) while its commands run; a signal to it (SIGINT, SIGTERM, SIGHUP: npm's for Ctrl-C) goes to the command that runs, and the script ends with that signal once the command ended, where the guest's sh would end at once and leave the command running. Anything else (pipes, `$()`, globs, `if`, `test`,...) runs in the guest's sh, as before |
| Unix sockets | between host processes, on any path; a guest's socket file is ECONNREFUSED to a host process, and the other way round |
| UDP | `dgram` between host processes on the pod's loopback (127.0.0.0/8, `::1`): `bind` (to the wildcard or the loopback; port 0 an ephemeral port, 32768 to 60999; `EADDRINUSE`, `reuseAddr`), `send`, `connect`, an IPv4 datagram to a dual-stack socket from an IPv4-mapped address, buffer sizes doubled as Linux's; elsewhere `ENETUNREACH` (Known gaps) |
| Threads | `worker_threads`: each thread a Worker of its own (about 170 ms to start), with `workerData`, ports, `receiveMessageOnPort`, `SHARE_ENV` and shared memory (`workerData` and what the parent sends before the start go on the thread's environment port, past the page: a `SharedArrayBuffer` in them, a wasm Memory's view, is not kept there after the thread ends; on Firefox they go with the start, through the page, whose garbage collection lets them go); `resourceLimits` are ignored, heap snapshots unsupported; the wasm threads of `@pnpm/wasm` (a script whose graph is browser ESM and takes only `parentPort` and `workerData` of node's, by its package's name and version) are light threads: a module Web Worker of the process without node's lib, a few MB and milliseconds each, not counted against `hostExec.maxThreads` (`WEBPOD_LIGHT_THREADS=0`: none); so are emscripten's pthreads (a node build of emscripten's started again as each thread: `@img/sharp-wasm32`'s libvips threads, 4 to 7 a sharp process, sharp 0.32's in host mode and 0.33's on), once one of the four light Workers a process starts ahead when it loads such a build is ready (Chromium and WebKit start a Worker's own Worker only while it runs its event loop, and emscripten's main thread may wait for a new thread at once), else as a thread of its own. On WebKit `Atomics.wait` (the program's too, and in a napi-rs substitute's Web Worker threads) waits in slices of 100 ms, so that JavaScriptCore's garbage collections of a blocked thread's heap end (`src/pipe.js`, `waitGC`), and so do a napi-rs substitute's wasm waits (`memory.atomic.wait32` / `wait64`, Rust's futexes in rolldown's and oxc's idle threads: its module is rewritten when it is compiled, each wait in 100 ms slices with its `sched_yield` between them, which lets the collection end; `src/wasm-gc.js`; `WEBPOD_WASM_GC=0`: as it is) and an emscripten pthreads build's (sharp's libvips threads idle in their futexes, which wait without a timeout: the module its glue compiles, or sharp 0.32's binding's, with the glue's empty `_emscripten_check_blocking_allowed` between two slices); a notify between two slices that leaves the value as it was is missed (the wait ends at the next notify or its timeout), which the usual libraries do not do (they store, then notify) A napi-rs substitute's with Web Worker threads has its wasm waits so on every engine, its `sched_yield` then making the thread spawns its threads asked for (emnapi's `spawn-thread` message, which the process's main thread answers while the asking thread waits): in the addon's wasm the main thread reads no message, and a spawn asked for meanwhile by a thread that its wait waited for in turn left both waiting for good; on Chromium and WebKit a Worker made then starts once the main thread is back in its event loop (above), a pool thread at once (`WEBPOD_WASM_GC=0` turns this off as well, on every engine). |
| JSPI | `WebAssembly.Suspending` and `WebAssembly.promising` (JavaScript Promise Integration) are the browser's: a host process has them where its Worker does, which node 22 has not (the guest's node, so not without host mode either). In Chromium 159, Firefox 159 and WebKit 27.2 (Playwright) a wasm stack suspended on a Suspending import's promise lets the process's other callbacks run, and those may block meanwhile (sync fs, `spawnSync`, `Atomics.wait`, on WebKit in waitGC's 100 ms slices) or suspend a second stack; a rejected promise is an exception in the wasm, out of the promising export. Older Safari and iOS releases may lack it |
| `vm` | contexts without a realm of their own (`packages/host-exec/README.md`, "vm contexts"): the built-ins are the process's, so `instanceof` across a context and a change to a built-in's prototype are not separate; a name nothing defines reads as undefined, and a strict script may assign to one; `timeout`, `microtaskMode: 'afterEvaluate'` and vm modules (`--experimental-vm-modules`) fall back to the guest |
| ES modules | a graph with a cycle (which the browser's module loader cannot link) is linked and run by host mode's own loader, the one `require()` of an ES module uses: the same order and live bindings, a top-level await waited for as node does; one with a top-level `for await` falls back to the guest. `require()` of an ES module as node 22's (top-level await: `ERR_REQUIRE_ASYNC_MODULE`); `module.syncBuiltinESMExports()` gives a builtin's named exports its exports object's values again, as node's |
| `AsyncLocalStorage` | follows `await`, `then()`, timers, `nextTick`, `queueMicrotask` and the callbacks of fs, net, dns and child processes, as node 24 does (`--experimental-async-context-frame` on node 22's lib), except in processes whose main script (its real path) is npm's, npx's, yarn's, pnpm's, corepack's or TypeScript's `tsc` / `tsserver` (`ACF_SKIP` in `packages/host-exec/src/acf-frame.js`: they need no store across `await` and would pay for it most; their children decide for themselves; `WEBPOD_ACF=1` turns it on there too); sources are rewritten for it as they load (`packages/host-exec/README.md`, "AsyncLocalStorage"), so an async function's `toString()` shows the rewrite (`__wp_acf`: its source run elsewhere, in a guest process or a page, throws a ReferenceError), a stack frame on a line with an `await` has another column than in node (the same line), and an async function of a string `eval` gets that is no literal loses the store after its awaits; `WEBPOD_ACF=0` turns it off (node's AsyncLocalStorage on async_hooks, which does not follow `await` here) |
| Dates | the engine's: on WebKit and Firefox `Date.parse` and `new Date(string)` read the strings V8 reads and they refuse (NaN) as V8 does for an ISO date with a UTC designator (`2019-05-28Z`, `2019-05-28 GMT`: docusaurus's blog post dates), lowercase `t` and `z`, whitespace around (an ISO date then at local midnight, an ISO date-time NaN, as V8's legacy parser has them) and a month with a year (`May 2019`); V8's other lenient forms are the engine's (JavaScriptCore: `2019-02-30` is NaN, V8's March 2) |
| `Intl` | the engine's ICU (or its own): `Intl.Segmenter`, `Collator`, `DateTimeFormat` and the other services follow the browser's data, not node's ICU: Chromium segments some text differently from node (docusaurus's reading time is 0.6 minutes there, 0.56 in node, and three of its chunks differ by a byte), WebKit and Firefox as node in that case |
| Timing | the tick queue and the microtasks run after each callback, and between two timers or two immediates of a round, as node's `runNextTicks` runs them: the rest of the round goes on in a task of its own, a MessageChannel message (setTimeout's would be clamped to 4 ms), with the round's time (about 5 µs a callback: 10,000 timers due at once take 40 to 60 ms, node 6 to 8 ms), so a host callback that came meanwhile (an fs or socket completion) can run inside the round, which node runs after it. A `process.nextTick` that a microtask queues outside such a round runs once that microtask ends, in node once all of them did |
| Stacks | V8's API on every engine: `Error.prepareStackTrace` gets CallSites (`getFunctionName()` null for an anonymous function, as in V8), `Error.captureStackTrace(obj, fn)`, `Error.stackTraceLimit` (10), `util.getCallSites()`; on JavaScriptCore (Safari) and SpiderMonkey (Firefox) the CallSites come from the engine's stack, so they know no receiver (`getTypeName()` is null, a method prints as `fn (file:line:col)`); on JavaScriptCore, frames of code under `node_modules` and of node's lib have no file or line (but those of the `bindings` package and of the modules that require it, which find a native addon from their own file), and an error the engine throws itself (`null.x`) keeps JSC's `Error.stack` (printed in V8's shape when uncaught) |
| Native addons | rollup and lightningcss as their wasm packages, esbuild's binary as esbuild-wasm, @swc/core as @swc/wasm of the same version (its `.swcrc` and `configFile` read as @swc/core's binding reads them; `bundle`, `experimental_analyze`, wasm plugins, `jsc.baseUrl` and `jsc.paths` fall back; minify's `mangleNameCache` is not kept between calls), @swc/html as @swc/html-wasm of the same version (the same output; a diagnostic's `span` is `{}`), @parcel/watcher on the mounts' change events, as its inotify backend reports them (a file renamed over another, as by `sed -i`, is a create of its name; a snapshot of `writeSnapshot` is in a format of its own: one the guest's native watcher wrote is not read), better-sqlite3 (node-gyp, 11.x to 13.x) as its binding on host mode's SQLite, the official wasm build node:sqlite has, under drizzle-orm and prisma's `@prisma/adapter-better-sqlite3` too (user functions, aggregates, window functions, virtual tables, `backup`, `serialize`; `loadExtension` and 13.x's databases from file descriptors fall back; what the official build lacks, WAL and the locks: Known gaps), sqlite3 (node-sqlite3 5.x and 6.x) as its binding on the same SQLite (its queues, events and errors; a statement runs within a task of its own, not on a thread pool, so `interrupt()` has nothing in flight to stop; `Backup` and `loadExtension` fall back; its install script, prebuild-install's download from GitHub or node-pre-gyp's, else a node-gyp build, runs as a host node script that writes a placeholder where the package's loader looks for the addon, which host processes load as the binding and regular node cannot: `npm rebuild sqlite3` builds the addon in the guest, `WEBPOD_COMPAT=0` in npm's environment runs the script), @electron-internal/extract-zip (electron 43 and later extract their download with it: `install-electron`, in electron-vite's `postinstall`) as its binding on the process's fs and zlib, as the native one extracts (modes, MS-DOS times, symlinks, its refusals and errors; no zip64), lmdb 2.5.x, 2.8.x and 3.0 to 3.5 (gatsby 5's datastore, @parcel/cache 2.12's, Angular's persistent build cache; their prebuilds, and a copy of one told by its bytes: gatsby's engines' `assets/node.abi83.glibc.node`) as their binding on a store of host mode's own, `data.webpod.mdb` beside `data.mdb` (Known gaps; another lmdb, 2.6, 2.7 or 2.9, falls back), sharp 0.32 (node-gyp, gatsby-plugin-sharp's) as `@img/sharp-wasm32` 0.33.5's binding with 0.32's options, fetched into the cache with `@emnapi/runtime` 1.2.0 (its images are libvips 8.15's: Known gaps), parcel 2's `@parcel/fs-search` and `@parcel/hash` on JS of host mode's and `@parcel/source-map` on its package's own wasm build (gatsby compiles its config with parcel 2.8), bcrypt (5.x, 6.x) as its binding on bcryptjs and argon2 (0.40 and up) as its binding on @node-rs/argon2's wasm32-wasi build, both fetched as below, every package of the fetch pinned to a version and its sha512 (`PASSWORD_HASH` in `packages/host-exec/src/substitutes.js`): their hashes, checks and errors, as the native code reads its arguments (a salt or a hash is a C string, a lone surrogate in a password U+FFFD, rounds 4 to 30, `$2a$`'s key length wraps at 255 bytes); bcrypt's asynchronous hashes run on Web Workers, `UV_THREADPOOL_SIZE` of them (4), as native's on libuv's thread pool, its synchronous ones on the process's thread; these fall back: a bcrypt password Buffer that is not UTF-8, a `$2a$` or `$2$` password of 255 bytes and more whose wrapped length cuts a character, a salt with characters outside bcrypt's base64 (the native hash of one reads uninitialized memory), argon2's `associatedData` and versions other than 0x10 and 0x13 (before the program's first side effect it reruns in the guest, whatever catches the error; after it the call throws `ERR_WEBPOD_HOST_UNSUPPORTED`), and any napi-rs platform package (`<name>-linux-x64-gnu`,...) as `<name>-wasm32-wasi` of the same version (oxlint's and oxfmt's bindings, `@oxlint/binding-*` and `@oxfmt/binding-*`, of which oxc publishes none, as ours: `@webpodjs/oxlint-binding-wasm32-wasi` and `@webpodjs/oxfmt-binding-wasm32-wasi`, built from oxc's tag with patches for WASI, webpod-tools' `scripts/oxc-wasip1`; no JS plugins, no symbolic links followed): from node_modules when npm installed it, else fetched from the npm registry with its dependencies into `/workspace/.webpod/cache/npm-wasm`, and nx's (`@nx/nx-<platform>`, which has no such package) as the wasm32-wasi build in nx's own package, the one nx's loader falls back to, with two fixes (nx 24's loader registers an older build's classes, and the build's `std::process::id` panics on WASI: `NX_WASI` in `packages/host-exec/src/impl-napi.js`; both apply to nx 23.3 to 24.1, whose packages have the loader's `__napi_rs_initialize_modules` and the debug build's name section; an nx where either finds nothing to fix exits 1 on the host, with "Missing Platform Dependency" or the build's panic in `new WorkspaceContext()` ("unsupported"), not in the guest: nx copies its addon into its native file cache before it loads it, a write after which the process cannot rerun there; `WEBPOD_NODE=guest` runs it in the guest); nx then runs in its WebAssembly mode: no daemon (it says so on stderr unless `NX_DAEMON=false`), no pseudo terminal or TUI, its file cache instead of its SQLite database, and no performance summary after a run (that build has no `formatDuration`; in the guest, nx's native binding keeps its database in `.nx/workspace-data`, whose WAL needs shared memory maps the 9P mounts refuse, `SQLITE_IOERR_SHMMAP`: give it `NX_WORKSPACE_DATA_DIRECTORY=/dev/shm/nx-data` there); others (node-gyp builds, napi-rs packages without a wasm build) fall back. A napi-rs substitute's wasm threads are Web Workers, or `worker_threads` threads for `@tailwindcss/oxide` and nx, whose synchronous calls wait for threads that read files, oxlint and oxfmt, whose threads walk the project and write their output (and start one after the other: they are loaded with the addon, `NAPI_THREADS_AHEAD`), and `@rspack/binding`, whose threads list directories (its WASI's readdir stats every entry again at each call: N²/4 file system calls a Web Worker would make through the main thread) (`WEBPOD_NAPI_THREADS=web` or `node`: the one or the other for every addon); rspack's (`@rspack/binding-wasm32-wasi`, which finds no browserslist configuration itself) gets the project's as browserslist finds it (`BROWSERSLIST`, `BROWSERSLIST_CONFIG`, `browserslist`, `.browserslistrc` or package.json's `browserslist` from the context up, its `BROWSERSLIST_ENV` / `NODE_ENV` section); a Web Worker thread's WASI (@tybys/wasm-util's) lists a directory once for its `fd_readdir` calls and stats each entry once, its file system calls going through the process's thread; sass-embedded loads as sass ("Package redirects") |
| Native executables | esbuild's and TypeScript 7's run as the same version's wasm build, fetched there on first use: TypeScript's own `@typescript/typescript-wasip1-wasm` (7.1 on), else ours, `@webpodjs/typescript-wasip1` (the 7.0 releases: their tags built unmodified, webpod-tools' `scripts/typescript-wasip1`), else it runs in the guest; its `--watch`, `--lsp` and `--api` run in the guest (Go's wasip1 has no file watcher and one thread). pnpm 12 (a native executable its npm package wraps) runs on the host as its wasm build of the same version, `@pnpm/wasm`, fetched there on first use: its 40 to 60 `worker_threads` threads for an install are light threads (Threads, above), it keeps the platform packages of every libc (it cannot tell its own, and takes no `--libc`), and it gets no `NODE_EXTRA_CA_CERTS` that is the pod's CA (it refuses custom TLS trust roots; its requests are host mode's, the browser's TLS), nor do the processes it starts (its scripts, `pnpm exec`), whose TLS to the internet is the browser's too: only a TLS server of the pod's own a host process connects to would miss it; pnpm's install script then does nothing on the host, so its bins stay the placeholders that run its node entry; corepack's pnpm 12 (its `bin/pnpm.mjs`, which corepack runs as its own main module) too, and the native executable that entry downloads when it has none. `WEBPOD_HOST_PNPM_WASM=0` (or `WEBPOD_LIGHT_THREADS=0`, without which its threads would not fit in `hostExec.maxThreads`) runs pnpm 12's native executable in the guest, as 0.3.0 did by default: about 15 s for a `pnpm --version` there, 1 s on the host |
| WASI | `node:wasi` (preview1, and `wasi_unstable`) on the process's files and `/dev`: its stdin is the process's (a read waits for data or the end, as a pipe's; `poll_oneoff` waits for it), its stdout and stderr too, or the files given for them (`stdout: fs.openSync(...)`, read and written at their positions), fds 0 to 2 what node's uvwasi makes of them (a terminal is a character device that does not seek, wasi-libc's `isatty`; a pipe is a socket, a file a file; `/dev/tty` opened is a terminal, `/dev/null` a character device that seeks, and so is no stdin, spawn's `"ignore"`: ripgrep searches the cwd then, not its stdin); the preopens are the program's. Preview1 has no current directory (wasi-libc starts at `/`): a runner preopens `/` alone and passes the cwd as `$PWD`, where a build linked with a constructor that `chdir`s to it starts (R3's `crt-cwd.c`); with `.` preopened as well, wasi-libc takes an absolute path for one below `.`. Sockets and `proc_raise` are ENOSYS. Its environment has `WEBPOD_LOCK_OWNER`, `<pid>.<tid>.<session>`: the process (its thread) as host processes name a lock's owner (`host-lock.js`), whatever the environment said, as `getpid()` is the process's own; a program that makes its lock files in that form (a symbolic link to `<pid>.<tid>.<session>.<time>.<random>`, as @webpodjs/tool-sqlite's `sqlite3` makes its `<db>.lock`) holds them as host processes do, which do not take them over while it runs; a tool's node program gets the same from `globalThis[Symbol.for("webpod.host")].lockOwner()`. A host process's child that is a wasm program runs on the light WASI runner (`dist/wasi-worker.js`): a Worker of its own without node's lib, the same files, `/dev`, stdin pipe, stdout and stderr, fds 0 to 2 of node:wasi's types (a pipe a socket, a terminal a character device, no stdin `/dev/null`'s), with `/` preopened and the cwd as `$PWD` (a `PWD` the parent passes is replaced), and `WEBPOD_LOCK_OWNER` its own (`<pid>.<thread id>.<session>`, host-lock.js's name for this process, which the dot-file locks of a WASI program such as the tool packages' sqlite3 take; an inherited one is replaced), about 4 MB where a host node process takes about 48 MB (Performance). Which are: an executable file that is a wasm module (argv as exec'd), and a tool launcher (wpm's, "Tools (wpm)") where node would run it on the host, whose plan as wpm's runner makes it (`resolveTool`: the project's pin in `.webpod/tools.json`, the manifest's command) is a command of `abi: "wasip1"` that needs nothing but `stdin`: its `wasm`, `argv0`, `args`, `env` (`${pkg}`, `${cwd}`, `${home}`), `cwd`, and its `memoryMB`, reserved before the program starts as the runner does (exit 75 past `memoryWaitMs`, saying why). Otherwise (a version not installed, an argument the manifest sends to the guest, other needs, the node abi, a launcher that names no package) the launcher runs as the node script it is, and its runner does what the plan says. `WEBPOD_WASI=0` in the child's environment: node runs it, as before. Its exit code is the program's; a kill ends its Worker (no handlers: the signal's default action), a trap is `SIGABRT` (`<argv0>: wasm trap:...` on stderr), a write to a pipe nobody reads `SIGPIPE`. On WebKit, which does not end a terminated Worker's wasm loop that makes no call (Safari, iOS), its module's loops are polled (`src/wasm-stop.js`: rewritten once a page as it is compiled, its hot loops 2 to 10 % slower), so a killed program that computes stops too (`WEBPOD_WASM_STOP=0` in its environment: not rewritten, it runs on until the page closes; `=1`: on any browser). A WASIX program (one that imports `wasix_32v1`, as libwebpod-wasix's builds do) runs there too, its wasm on a thread of the process: a second such Worker, which the controller starts as the process's thread and ends with it (wasix-lite's first step, `docs/design/wasix-lite.md`): `dup`, `dup2` and `FD_CLOEXEC` on open file descriptions (fds 0 to 2 can be replaced), one-way pipes of 64 KB (a socket's type, `O_NONBLOCK`, `EPIPE` with `SIGPIPE`) that `poll` waits on, `getcwd` and `chdir`, its pid and its parent's, and signals in Linux's numbers: once the program has a signal callback its owner sends it every one but `SIGKILL` and `SIGSTOP` (without one a kill ends it, as above), and a timer's `SIGALRM`; the callback gets each after the call it came in, or in the wait it came in (a read of a pipe or stdin, a sleep, `poll`), which then fails with `EINTR` or goes on as the callback says (`SA_RESTART`); a computation without calls sees it at its next call. Its children (`proc_spawn3`, `proc_spawn2`: libwebpod-wasix's `posix_spawn`, `system`, `popen`; wasix-lite's second step) start as a host process's do (node, wasi, the guest's, the route's answer), from the cwd and with the environment it gives them, their fds 0 to 2 what its fd table makes of them after the file actions (one of its own, a pipe's end, a file opened again by path at the offset it had, nothing; a node child keeps pipe ends at fds 3 and up), a parent that does not read their pipe holding them back as on Linux, with the dispositions it gives them (an ignored signal stays ignored); `proc_join` (`waitpid`: blocking, `WNOHANG`, any child, exit codes and signals; `EINTR` when a signal its callback takes comes in the wait), `proc_signal` (`kill`: its children, anyone else through the controller as a node process's), SIGCHLD at a child's end. Its sockets (wasix-lite's third step; libwebpod-wasix's `socket`, `connect`, `listen`, `getaddrinfo`,...) are a host node process's: TCP through the net Worker (the pod's routes, egress mode, CORS proxy, relay and deny rules; a non-blocking `connect` is `EINPROGRESS`, then `poll` and `SO_ERROR`), a listen held in the guest by the agent (previews, `pod.fetch` and the guest reach it), UDP on the pod's loopback and unix sockets between host processes, names through the net Worker's lookup (A records: the guest's fake IPs); `poll` and `select` wait for them, a blocking call takes a signal as a pipe's read does (`EINTR` or `SA_RESTART`), `MSG_PEEK`, `MSG_WAITALL`, `SO_RCVTIMEO` and `SO_SNDTIMEO` work, `SO_REUSEADDR`, `TCP_NODELAY`, `SO_KEEPALIVE` and the buffer sizes are taken and read back; a connection to one of its own listeners has Linux's ports at both ends, and the close of one end resets the other once it sends. Its TLS (curl's OpenSSL) trusts what the guest's does: the pod's CA file, the system bundle and the agent's hash directory are in the read-only tree at the guest's paths (read from the guest once the agent installed the CA), and the CA's variables (`SSL_CERT_FILE`, `SSL_CERT_DIR`, `CURL_CA_BUNDLE`,...) are the guest's, given to a `pod.spawn`'s host process too. A socket is not a child's stdio (the child gets nothing there). Its threads (wasix-lite's fourth step: a build for wasm32-wasip1-threads, libwebpod-wasix's threads build, wasi-threads' `thread-spawn`; WASIX's `thread_spawn_v2`, `futex_*`, `thread_join`, `thread_signal` too) are a thread Worker each on the process's shared memory, at most 64 at once (pthread's threads, mutexes, conditions, thread-local storage, `errno` a thread's; `pthread_create` returns once the thread runs, tens of milliseconds); their fds, cwd, children, sockets and timer are the process's, every call of them from a thread a round trip to the process side (a blocking one waits there without blocking it: a signal the thread's handler takes interrupts it, `EINTR` or `SA_RESTART`). A signal of the process's (its owner's kill, another process's, `SIGALRM`, `SIGCHLD`) runs on the main thread, one of a thread's own (`SIGPIPE` of its write) on that thread; `exit`, a trap or a signal's default action on any thread ends the process, as `main`'s return does; wasi-libc's threads have no `pthread_exit`. On WebKit their `memory.atomic.wait32` and `wait64` wait in slices (`src/wasm-gc.js`, as a napi-rs substitute's). Another process's kill of a host child that has a handler for the signal reaches the handler. `fork` and `exec` trap. A file's permission bits, which WASI has not, are in `__wasi_filestat_t`'s padding (`fd_filestat_get`, `path_filestat_get`), a runner's extension of ours: at offset 20 a u32, `0x80000000 | (st_mode & 07777)`, 0 when they are not known, the padding's other bytes 0 (libwebpod-wasix's `access`, `faccessat` and `stat` read it when its top bit is set: git skips a hook that is not executable; on other runners the bits are not there, as WASI has it). A tool package of `abi: "wasix-lite"` runs there (Tools: its `needs` up to `stdin`, `spawn`, `net` and `threads`); `webpod.host.caps` has `wasixLite`, `spawn`, `net` and `threads`. A module that imports other functions (the rest of WASIX) runs in the guest instead, as a node process that falls back. Processes started by the guest (the shim) and `pod.spawn` are node: a launcher there is node's |
| Synchronous calls | a process in `execSync` / `spawnSync` serves no connection meanwhile (as node) |
| Coverage | V8's precise coverage, for `node:inspector`'s `Session` (`Profiler.enable`, `startPreciseCoverage`, `takePreciseCoverage`, `stopPreciseCoverage`, `disable`; `Debugger.enable` / `disable`: `@vitest/coverage-v8`, jest's v8 provider) and from the start with `NODE_V8_COVERAGE` (c8: `coverage-<pid>-<ms>-<threadId>.json` at exit, one for each thread and child, with the source map cache; `--enable-source-maps` maps stacks too). The code compiled while it is on from a `file:` URL outside `node_modules` (CommonJS, ES modules, `require()` of ES modules, `vm.Script`, `vm.compileFunction`, vm contexts) is instrumented to count what V8 counts, at V8's ranges and with V8's function names; its stack positions and `Function.prototype.toString` are the file's, through the rewrites after it too (`import()`, `AsyncLocalStorage`'s, direct `eval`'s). Instrumented code runs slower (vitest on unjs's tests: 13.4 s with coverage, 10.9 s without, Chromium). Any other inspector method makes the process fall back; `Session.connectToMainThread` is unsupported (a thread has a session of its own) |

### The signal word

A host node process's signal handlers run in its event loop, as node's, so a program that waits in a synchronous read
of stdin (Pyodide's `input()` and REPL read with `fs.readSync(0)`) or computes (a Python loop) does not see Ctrl-C
until it returns. `globalThis[Symbol.for("webpod.host")].useSignals()` gives it its process's **signal word**,
the same `Int32Array(2)` on a `SharedArrayBuffer` at each call:

- `[0]`: the last signal delivered to a handler of the process's own, by its number (SIGINT 2). Whoever delivers it
  writes it before the signal goes out (the guest shim's bridge for Ctrl-C and the guest's `kill`, the parent for
  `child.kill()`, the controller for another process's `process.kill`, the process for its own), and the program
  clears it once it took it: Pyodide's interrupt buffer (`pyodide.setInterruptBuffer(word)`: Python raises
  KeyboardInterrupt at its next check, in a computation too, and sets it back to 0).
- `[1]`: how many such deliveries there were (it wraps), an `Atomics.notify` on it each time.
- From the first call on, each such delivery ends a read of stdin that waits (`fs.readSync(0,...)`, `/dev/tty`'s) with
  an error of `code` `"EINTR"` (`errno` -4, `syscall` `"read"`, `signal` the signal's name): the read that waits
  when it comes (within 50 ms), else the next one that would wait (the program had no turn to take it in yet); several
  before a read are one `EINTR`, and a read that finds data returns it. The handler runs after, in the event loop (as
  node's, not if the loop has nothing else left then). One the program took meanwhile (Python in a computation) still
  ends the next such read: a program reads again after an `EINTR` that left it nothing to handle, as CPython does
  (PEP 475).
- A signal the process has no handler for takes its default action, as before, and is not written; nor is a resize
  (SIGWINCH). Without the call nothing changes: a read that waits goes on, as node's.

The process's owner and the controller get the word with the signals it has handlers for (its `signals` message,
`packages/sdk/src/host-exec/protocol.ts`). WASI programs are POSIX's: a wasix-lite program's read that waits ends with
`EINTR` when its signal callback takes a signal (the WASI row above).

## Known gaps

The task that closes one updates this list when it is merged:

- An ES module the realm's engine loads has two namespace objects: `import * as` in another module gets that of the
  wrapper its importers load (`webpod-esm:`, which records the module's namespace for a later `require()`), `import()`
  and `require()` get the module's own. In node they are one (`import * as ns` and `await import()` give the same
  object).

- ES modules in a cycle (an import graph's, which blob: URLs cannot load: its modules run on require()'s linker, each
  from a stub in its place) have two namespace objects each: the cycle's own, which its modules' `import * as` and
  `require()` get, and its stub's, which the graph's other modules and `import()` get. In node they are one. A name
  such a module imports from a module not of the cycle that does not export it is node's SyntaxError when the module is
  about to run, not before the graph runs (the modules before it in the graph have run). Where the cycle's module the
  engine reached first has a top-level await, a module not of the cycle that imports another of its modules does not
  wait for it (node's waits for the cycle's root, its CycleRoot), as on the whole graph's sync linker before.
  The modules the engine evaluates after the cycle's first module ran and before its last (they run from stubs too)
  share its error: where one of them throws, `require()` of another the graph did not get to throws that error, where
  node's evaluates it (`import()` of it does).
- AsyncLocalStorage: each module of an `import()`'s graph starts in the import's context (`als.run(store, () =>
  import(url))`): a module whose top level calls `als.enterWith(other)` has that store for itself and what it calls,
  not for the graph's modules evaluated after it, which see the import's store where node's see `other`.

- Tools (wpm): each pod downloads its own, into its `$HOME`; there is no cache across pods yet.
- npm's and yarn 1's commands on their global packages run in the guest from their start: npm's with its global
  switch (`-g`, `--global`, `--location=global`; `npm_config_global` or `npm_config_location` in its environment), but
  those that print a path or a setting (`npm root -g`, `npm prefix -g`, `npm config get prefix -g`; `npm config set -g`
  writes the global npmrc, `/usr/local/etc/npmrc`), and `npm link`; yarn 1's `yarn global` (but `yarn global bin` and
  `dir`), `yarn link` and `yarn unlink`, and corepack's yarn's `yarn global`; started by the guest (the shim) and by
  `pod.spawn`. Their packages are in the guest's `/usr/local`, npm's prefix (`lib/node_modules`, their bins
  linked in `bin`; yarn's in `share/.config/yarn`), on the guest's root disk (its overlay on the pod's data disk), which
  the page does not share: host processes see the image's there, a read-only copy of its npm, corepack and yarn 1. On
  the host such an install failed with EROFS once npm had written its cache in `$HOME`, too late to run it again in the
  guest (`npm i -g cowsay`: exit 226 after 4.4 s), and `npm ls -g` listed the image's packages, not what the guest had
  installed. In the guest it takes the guest's node's time (Chromium: `npm i -g cowsay`, 41 packages, 3 min 51 s), and
  so do the bins it installs, whose scripts host processes do not see (`cowsay hi` 12.8 s). A host process's own (an
  npm script's `npm i -g`) still gets EROFS. Instead: `npx <package>` (from npm's cache in `$HOME`, on the host), the
  project's own install (`npm i -D <package>`, then `npx <bin>` or a script), or a tool package (Tools (wpm), above).
- After `corepack enable` in the guest, which links `yarn` and `yarnpkg` in `/usr/local/bin` to corepack's shims, the
  guest's `yarn` (a terminal's, its scripts') is corepack's on the host too (the shim follows the guest's link),
  but a host process that starts `yarn` or `yarnpkg` from `PATH` (an npm script's `yarn build`, a host `sh -c`'s) still
  runs yarn 1: its `/usr/local/bin` is the image's, the read-only tree. yarn's own children (`yarn run`'s scripts) start
  yarn through yarn's `PATH` wrappers, the same yarn; `corepack yarn` is corepack's everywhere.
- yarn 1 keeps every optional package of an install in its cache, every platform's (it leaves the others out only
  when it links node_modules): a SvelteKit app's with vite 8 (rolldown's 16 bindings, about 32 MB each) is 607 MB, a
  Nuxt app's 1.3 GB, as natively; npm and pnpm fetch this platform's alone. A host process's cache is
  `$HOME/.cache/yarn`, in the origin's storage: in Linux WebKit (a quota of 1 GB, Playwright's and GNOME Web's) the
  SvelteKit app's cold install fails with ENOSPC, and the entry it left half written fails the next one (`There should
  only be one folder in a package cache`: `yarn cache clean`); Chromium's and Firefox's quotas, a share of the
  disk, had room for it.
- A program the guest's shell starts with its stdin from a file (`rg x < in.txt`) or a character device other than
  `/dev/null` gets it through a pipe on the host, so its fd 0 is a pipe (a socket) to it, not the file or the device: it
  reads the same bytes, but what takes a regular file's size or seeks it does as with a pipe (`< /dev/null` is no stdin
  there, as natively; an agent before does not say, and the host gets an empty pipe).
- Precise coverage (above): the scripts compiled before `startPreciseCoverage` are not reported, and
  `NODE_V8_COVERAGE`'s files have the program's `file:` scripts outside `node_modules` only (node's
  also list `node:` modules and `node_modules`, which c8, jest and vitest leave out). A generator
  with a rest or repeated parameter, a `"use strict"` body or `arguments` counts its calls at its
  first `next()`. Counts that depend on the engine differ (the calls of a sort's comparator:
  Chromium 17 for node's 18).
- `node --test`: the reporter's stream advances between a test file's tests here, in node once they
  have all run, so what a test or a hook writes itself (`console.log`) and a test file's warnings
  (ExperimentalWarning) can come at another place among the reporter's lines (the tap reporter's `#`
  lines, and with `--experimental-test-isolation=none`); the lines themselves are node's.
- DNS records other than A and AAAA (`dns.resolveSrv`, `resolveTxt`, `resolveMx`,..., `dns.reverse`)
  come from the pod's resolver, the guest's: with a relay, an upstream resolver through it
  (`network.dns`, docs/deploy.md; the names asked go to the relay's operator and the upstream), the
  results as node's. A and AAAA records never come from there (`resolveAny` has none, `resolve4`
  gives the fake IPs `dns.lookup` does). Without a relay, with `network.dns: false`, or with routes
  that deny the upstream, there are none: `ENODATA` (`ENOTFOUND` for a reverse lookup), so a
  `mongodb+srv://` connection string does not resolve. `dns.setServers` changes nothing.
  `WEBPOD_NODE_TRACE=1` says why a query failed when the pod is the cause (no resolver, the routes
  deny the upstream, the relay refused it, no answer in 5 s).
- Servers (above): a port is one host process's, whatever the address. Another process's server on the same port
  at another address (`127.0.0.1` beside the guest's address, `::1` beside `127.0.0.1`, an `ipv6Only` `::` beside
  `0.0.0.0`) gets `EADDRINUSE`, where node takes both, and so does the same process's on `::1` beside `127.0.0.1`
  (the guest holds the two as one); a process's servers on one port at addresses the guest tells apart (`127.0.0.1`
  and the guest's address) get all their connections at the first. `ipv6Only` is not kept: such a server on `::`
  takes IPv4 connections too. Every connection's peer is the pod's loopback, the page's, the guest's and a pod's of
  its LAN alike: a check for local clients by address cannot tell them apart.
- electron's download (`install-electron`, electron's `postinstall` before 42) goes through the browser's
  `fetch()` and GitHub's release URL redirects without CORS headers (its 302 has no
  `Access-Control-Allow-Origin`), so it fails in the guest as on the host unless a mirror whose
  responses have them serves it (`ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron/` with
  `ELECTRON_CUSTOM_DIR={{ version }}`), or a CORS proxy or relay route carries github.com and
  release-assets.githubusercontent.com.
- A registry (or any server) that speaks HTTP/1.1 gets at most 6 connections at once from the browser's `fetch()`,
  which host processes' and the guest's requests to it go through (the browsers' limit per host for HTTP/1.1, in
  Chromium, Firefox and WebKit alike), where npm opens up to 15 and pnpm 16: an install's downloads from it queue in
  the browser. Verdaccio as it is, a private registry behind a server without HTTP/2, any `http://` one (browsers
  speak HTTP/2 over TLS only) are such; the public npm registry speaks HTTP/2, on which the requests share one
  connection. Where such a registry's installs matter, serve it over HTTPS with HTTP/2 (a reverse proxy in front of
  it: nginx's `http2`, Caddy). The network path itself adds a few milliseconds to a request (nuxt's install
  from a registry 40 ms away over HTTP/2 took 37.6 s in Chromium, 47.5 s in WebKit, 32 to 34 s natively; each
  response's head 44 to 52 ms in all three).
- UDP: host processes' `dgram` sockets reach one another on the pod's loopback only (Differences, "UDP"). A
  datagram to any other address fails with `ENETUNREACH` (a browser sends no UDP; the first says so on stderr),
  multicast (`addMembership`) with `ENOSYS`, and the guest's UDP sockets are not reached, nor the other way
  round: the guest's loopback is its own. A program that needs either runs in the guest with `WEBPOD_NODE=guest`
  (with a relay the guest's UDP goes out through it).
- TLS over a stream that is no socket (`new tls.TLSSocket(duplex)`, `tls.connect({ socket: duplex })`) fails
  as unsupported: host mode's TLS is the net Worker's, on its sockets. Such a stream itself works
  (`JSStreamSocket`: http2-wrapper, got 11 and later).
- Firefox delivers a `SharedArrayBuffer` over a `MessagePort` between Workers only sometimes: there a
  worker_threads message with one (or with a port) goes through the page's main thread instead (the controller's
  relay), a hop more. Firefox and WebKit lose a `MessagePort`'s messages on their way to it when it is sent on to
  another thread: there every worker_threads message that is not in a port's mailbox (one with a
  `SharedArrayBuffer`, a port, or bigger than 16 MiB) goes that way, slower while the page's main thread is busy.
  Such messages wait in the Worker of the thread the port's end was in when they came: a thread that sends the port
  on and then stops before it took them (it calls `process.exit()`, `terminate()` stops it, or its process's end)
  loses them, and the port's later messages wait for them. A thread that ends by itself (its last callback done)
  passes them on first; Chromium sends none that way.
- WebKit keeps about 15 shared WebAssembly Memories alive at once in a page when their maximum is 4 GiB (65,536
  pages, napi-rs wasm addons': one per addon in each process that loads it, which its threads share), more with a
  smaller maximum: 17 at 3 GiB, 22 at 2 GiB, 36 at 1 GiB, 64 at 512 MiB, 125 at 256 MiB (their initial size does not
  count; Chromium: 125 at 4 GiB, Firefox: over 200; Playwright's browsers on Linux). One more fails with
  `RangeError: Out of memory`, which napi-rs loaders report as "Cannot find native binding". A process's Memories go
  with it and its threads: so many processes with such addons at once are the limit, not how many ran before. What
  they use is far below their maximum: oxlint's and oxfmt's bindings start at 250 MiB and grew to 298 and 367 MiB on
  TypeScript's lib (15 MB of JavaScript), rolldown's and tailwind's oxide start at 1 GiB, and stayed there for a vite
  build of 400 React modules. Safari on iOS has less address space: not measured.
- A detached child (`detached: true`) whose stdin is a pipe from its parent does not read EOF when the
  parent ends: it waits for input that does not come (natively the kernel closes the parent's end of the pipe,
  and a child that reads its stdin to its end, as esbuild's service, exits then). Give such a child
  `stdio: "ignore"` for its stdin, or end `child.stdin` before the parent exits. Children that are not detached
  end with their parent.
- TLS between host processes (`https.get` of a host TLS server on the pod's localhost): the
  client checks the chain the server was given (`cert`) by name and dates, not its signatures,
  against its `ca`, else `NODE_EXTRA_CA_CERTS`; host mode has no public root certificates
  (`tls.rootCertificates` is empty), so a server's certificate from a public CA is trusted only
  through `ca`. Its servers' certificate is the default one (`addContext` and `SNICallback` are not
  asked), one in `pfx` is unknown to their clients (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`), and they
  get no client certificates: mutual TLS does not work (a client that sends one is not seen with
  it; a server that requires one refuses every client, as node does a client without one, and the
  client sees the connection reset, not OpenSSL's alert).
- SQLite (node:sqlite, better-sqlite3) is the official wasm build's, 3.54.1, as published: not
  better-sqlite3's own compile, so FTS3 and FTS4, GEOPOLY, SOUNDEX, STAT4 and `DELETE` / `UPDATE...
  LIMIT` are missing (no such module, a syntax error), and `sqlite_version()` is 3.54.1.
  `journal_mode=WAL` stays a rollback journal (the pod's processes share no memory for its index),
  and a lock is a `<db>.lock` symlink to its owner (unix-dotfile's lock, which every host process
  sees), any lock, a read's too: while one connection reads (a statement running, an iterator) or
  writes (a transaction), the others wait (`timeout`, `busy_timeout`) even to read, in the same
  process too. A process's locks are removed when it ends (its exit, an uncaught error, a
  fallback); one whose owner is gone (a process killed, a `worker_threads` thread terminated, one of
  before the page reloaded) is taken over by the next connection that wants it, which rolls back
  what the killed writer left unfinished, as after a crash. A `<db>.lock` that is a directory
  (SQLite's own unix-dotfile lock: a WASI build's `sqlite3` that does not name its owner from
  `WEBPOD_LOCK_OWNER`, WASI above, or one in the guest; a host mode before 0.3.0) names no owner:
  it is taken for gone once 10 s old (SQLite touches it only when it locks more), so such a program
  that holds a transaction open longer can have its lock taken over. A WASI instance that keeps a lock
  between calls into it (a reactor) and node:sqlite on the same database in one process and one thread:
  host-lock.js takes the instance's lock for one this thread left and takes it over (the sqlite3 shell
  is a process of its own, which this does not touch). Of a pod in several tabs
  (`shareTabs`), only the one that holds the workspace runs host processes on it, so those of two tabs
  never use a database at once; when that tab closes, the next one's take over the locks its processes
  left (their session is gone, as after a reload) and roll back what they left unfinished.
- better-sqlite3 11.x and 12.x get their addon from their install script (prebuild-install downloads
  it from GitHub, in the guest's shell): without it (`--ignore-scripts`, pnpm without the build
  approved) `bindings` cannot find it, as natively; 13.x ships its prebuilds. Of a connection's
  statements, the least recently used beyond 2048 are prepared again when used: one whose table was
  dropped meanwhile throws before the `verbose` logger sees it (natively after).
- lmdb (2.5.x, 2.8.x, 3.0 to 3.5) keeps a database in `<dir>/data.webpod.mdb` (`<file>.webpod-lmdb` with `noSubdir`;
  one of the name before, `<dir>/.webpod-lmdb`, moves there when it opens: a dot file, which cleans of a directory's
  files but dot files left behind, as gatsby's delete of its cache), an append-only file of the transactions' records,
  rewritten when it is twice its live data: not `data.mdb`,
  which the guest's native lmdb writes and host processes do not read. Values are stored as given (lmdb's
  compression is not applied). A read transaction is not a snapshot: it sees what other processes committed
  until it was renewed (lmdb's JS renews it at the first read after a turn of the event loop), and its own write
  transaction's operations. Each process and thread keeps the keys in memory (about 115 bytes an entry with its
  key: 23 MB for 200,000) and reads values from the file in 64 KB blocks (16 MB of them cached); opening a
  database reads the whole file (60 MB: 0.5 s in Chromium, 4 ms natively). A write transaction is about six round
  trips to the file server (a `putSync` of its own: 0.35 ms in Chromium, 0.02 ms natively); `get` and
  `getRange` take about twice node's time. A writer killed in a transaction, or a `worker_threads` thread
  terminated in one, leaves the lock to one of the next writers (natively, that thread's process then fails its
  next write with EINVAL). Of a pod in several tabs (`shareTabs`), only the tab that holds the workspace runs host
  processes on it (SQLite's, above): the lock its processes left when it closed goes to the next holder's.
  3.x's locks (`attemptLock`, `unlock`) and user shared buffers (`getUserSharedBuffer`, the `committed` event) are
  a thread's own (natively its process's, across its threads), and its `instructedWrite` (timestamps) is not
  supported; `getAsync` reads on a later turn of the thread (natively in a thread of lmdb's), and its value is a
  copy of its own (natively a view of a 256 KB buffer, a new one for every 256 KB of values read, kept until the
  process ends: memory that grows with the reads). A `getAsync` of a key that is not there throws an uncaught
  MDB_NOTFOUND (natively a segfault: lmdb's JS has no branch for it, its callback's `lmdbError` throws); for keys
  that may be missing use `get` or `getMany`.
- A sort whose comparator is not consistent orders as the engine's sort does: gatsby's
  `reorderHeadComponents` (-1 when only the first is a `<meta>`, else 0) leaves a page's `<meta>` tags after
  its inline styles in Firefox (Chromium and WebKit move them first, as node does).
- sharp 0.32 runs on `@img/sharp-wasm32` 0.33.5, libvips 8.15 (0.32 has 8.14): its PNG, WebP, AVIF and JPEG
  output are not the native build's bytes (gatsby build's icons, gatsby-plugin-image's images and placeholders,
  and the chunks and pages that embed them; the same build with the wasm sharp natively gives the same files as
  host mode's). `sharp.versions` has only `vips` and `sharp` when the package has no `vendor/` for the
  platform; `tint` is the colour of lightness 50 with 0.32's Lab chroma.
- The Vite manifest of rolldown's wasm build (vite 8) keys a virtual module's chunk relative to
  `/`: in its WASI the current directory is always `/` (wasi-libc's), not the process's. A virtual
  entry's CSS then gets an entry of its own, under the key relative to the project: React Router 7's
  build moves that one to the client, so `build/client/assets/server-build-<hash>.css` is there too,
  an unreferenced copy of the root stylesheet. Natively the same happens with
  `NAPI_RS_FORCE_WASI=true`: it needs rolldown to make its paths absolute against its root or cwd
  option, or to start in the process's directory (https://github.com/rolldown/rolldown/issues/12054).
- SolidStart 2's `vite dev`: after an edit the page sometimes shows the old module until another edit
  or a reload. It is a race of vite's module runner (upstream): an SSR request that has not finished
  when the full reload comes leaves the runner with the old module, and native node shows it too when
  the file watcher is 8 to 12 ms late. On WebKit a host process's `fs.watch` and its SSR are slower,
  which puts more edits in that window.

## Diagnostics

`WEBPOD_HOST_DIAG=1` in a host process's environment (`hostExec.env`, a spawn's `env`, or exported in the guest)
makes the process post traces, which the SDK logs as warnings (`host-exec [pid] diag...`): its state every 2 s (its
last file system operations, event loop, mounts, sockets and children), each blocking wait past 5 s (a 9P reply,
`spawnSync`, the controller, stdin), and each wasm compilation and instantiation before and after. In its Worker,
`self.__webpodDiag()` returns that state while the event loop is free. runs vite
dev with it in a loop and asks every Worker when one gets stuck. `WEBPOD_NAPI_DEBUG=1` prints the messages between a
napi-rs substitute and its Web Worker threads.

`WEBPOD_HOST_STATS=1` posts one trace at the process's exit (`host-exec [pid] stats {...}`): its wall and busy time, its
9P calls and waits, its mounts' caches (`vfs`: stat hits and misses, directory listings read, lookups answered from
them), the AsyncLocalStorage rewrite's work (`acf`), the phases of its start (`marks`: ms from its
Worker's creation, `timeOrigin`, to host-node.js loaded, the boot message, node's lib, node's bootstrap, the start
message, the main module, the exit) and what it compiled (`lib`: node's own modules, `cjs`, `esm`: count, length, ms;
for ES modules acorn's part, reads, and the rewrite cache's hits and stores). A WASIX program's: its wall
time from its Worker's start, its wasm memory at its end (`wasm.memoryMB`; a threads build's maximum, `maxMemoryMB`)
and the most threads it had at once (`threadsMax`). `WEBPOD_HOST_PROFILE=1` makes the process
`console.profile` from its start to its exit, for a DevTools client attached to its Worker
.

`await pod.hostExec._memReport({ timeoutMs })` (a debugging aid; not a stable API) asks every host Worker what its
memory is (`src/mem-report.js`) and sums the answers: each Worker's pid, argv (a thread's id and name), its
`WebAssembly.Memory` objects alive (made with `new WebAssembly.Memory`, a module's own, or imported from another
Worker: their limits, bytes now, whether shared, and who made them: the package from the stack, else the script, else
the module's; on WebKit a package's code has no location in its stacks), its napi-rs and light thread Web Workers, and
the page's SharedArrayBuffers for it (its `ctl`, its 9P sessions' rings). A Worker busy in a long task or blocked does not
answer in `timeoutMs` (1 s): it is listed with its last answer, `stuck`. No engine reports a Worker's JS heap there
(`heap` is null; Chromium's DevTools protocol has it per Worker, `Runtime.getHeapUsage`). It goes through an execution
origin's frame to the controller there.

## Performance

A wasm child's start: on the light WASI runner,
and with `WEBPOD_WASI=0` (node runs the launcher, which runs the program through `node:wasi`); native node running the
launcher for comparison. Memory: the renderer's resident set with 8 such children asleep, per child.

| | Chromium 159 | Firefox 159 | WebKit (Playwright) | `WEBPOD_WASI=0`, Chromium / Firefox / WebKit | native node |
|---|---|---|---|---|---|
| `git --version` (git 2.52, 4.2 MB) | 25 ms | 48 ms | 33 ms | 256 / 320 / 255 ms | 54 ms |
| `rg --version` (ripgrep 16, 3 MB) | 29 ms | 44 ms | 33 ms | 368 / 381 / 298 ms | 73 ms |
| `jq.a` on a pipe (jq 1.6, `wasi_unstable`) | 57 ms | 73 ms | 63 ms | 290 / 306 / 260 ms | 91 ms |
| 12 git children (init, add of 50 files, commit, status,...) | 0.75 s | 1.19 s | 1.08 s | 3.31 / 4.23 / 3.45 s | 0.9 s |
| memory per child (Chromium) | about 4 MB | | | about 48 MB | |

The first start of each tool compiles its module (60 to 150 ms more); the page's processes share it after that.

`npm install` of the fixture (vite 6 + react 19 + eslint, 154 packages, with
its lockfile), empty npm cache, a new pod each run, cold phase. Each
row is one machine on one day: compare within a row.

| | guest's node | host, in the page | host, in an execution origin | WebContainers 1.6.4 |
|---|---|---|---|---|
| Chromium 159, Linux, 4 vCPUs | 290 s (272–308) | 6.9 s (6.7–8.4) | | 2.9 s (2.7–3.0) |
| Chromium 159, Linux, 4 vCPUs | | 6.1 s | 6.4 s | |
| WebKit 27.2 (Playwright), Linux | | 8.1 s (7.8–8.5) | | |
| Firefox 159, Linux | 608, 612 s | 20.2, 20.1 s | 17.5, 16.7 s | |
| Firefox 159, Linux, 4 vCPUs | | 8.7 s (8.5–10.1) | 7.7 s (6.8–9.7) | |
| Firefox 159, Linux, 4 vCPUs | | 8.0 s (7.4–9.3) | 7.9 s (7.0–9.3) | |
| Chromium 159, Linux, 4 vCPUs | | 3.7, 3.8 s | 3.9 s | |
| Safari 27.2, Mac | 123.5 s | 7.8, 4.0 s | 6.3, 3.9 s | |
| iOS 26.0 Simulator | 171.3 s | 7.0, 6.7 s | 6.3, 6.9 s | |
| iOS 18.6 Simulator | 172.3 s | 7.1, 6.7 s | 6.5, 6.6 s | |
| Safari 27.2, Mac (0.2.0-rc.0 gate) | 117.1 s | 4.3, 2.8 s | 2.9, 3.6 s | |
| iOS 26.0 Simulator (0.2.0-rc.0 gate) | 162.8 s | 6.6, 5.8 s | 6.2, 6.1 s | |
| iOS 18.6 Simulator (0.2.0-rc.0 gate) | 170.3 s | 6.8, 5.9 s | 6.2, 5.9 s | |

 Safari and iOS rows ran 0.1.3's engine and `node` image, the gate's rows 0.2.0-rc.0's engine,
`node` and `node-fast`; Safari's second runs had the tarballs in the
browser's HTTP cache. Host npm's `node_modules` is the same as native npm's: types, modes, links,
the sha1 of every file and the lockfile (`packages/host-exec/test/run.mjs --npm`,
`--ignore-scripts`).

Where a larger cold install's time goes (nuxt's, 469 packages, a registry replica at 40 ms over HTTP/2 with its
packuments gzipped as the registry's, the test harness's in-memory 9P server; the CPU of the browser's threads from
`/proc`): native npm 27.3 s (26.2 s of CPU); Chromium 33.0 s (32.9 s of CPU, 23.7 of it the Workers'); WebKit 41.0 s
(52.7 s: the Workers' 26.3, its main thread, IPC and network process 17.8); Firefox 47.1 s (58.8 s: the Workers'
42.5). The same tree from a full npm cache: 14.8, 15.8 and 22.3 s. WebKit's host processes do npm's work in the time
Chromium's do; what it adds is its fetch, outside webpod's code: each chunk of a response (about 14 KB, an HTTP/2
frame's, compressed or not) goes from its network process over IPC to the page's main thread and on to the Worker
that reads it, 12 to 16 s of CPU for 638 MB of responses where Chromium takes 4, however the body is read (a stream,
`arrayBuffer()`, or on the page's main thread); npm 10 fetches every package's full packument (580 MB of JSON for
nuxt), as it does natively. Firefox runs npm's JavaScript in about 1.6 times Chromium's time.

`vite dev` of the same app (the Linux machine above; medians of 2 runs, 4 for the host in
Chromium; HMR is the median of 3 edits per run):

| | guest's node | host, Chromium | WebContainers | host, WebKit |
|---|---|---|---|---|
| spawn → the port answers | 47.2 s | 1.97 s | 2.29 s | 2.04 s |
| preview → first React render | 54.0 s | 1.55 s | 1.65 s | 1.66 s |
| HMR: write `App.jsx` → re-render | 1.19 s | 44 ms | 50 ms | 71 ms |

A host process's start (Playwright on the Linux machine above, the test harness's processes: a new Worker each,
node's lib as the SDK passes it; ms):

| | Chromium | Firefox | WebKit | native node |
|---|---|---|---|---|
| `node -e ""`: a new Worker | 126–130 | 165–175 | 102–118 | 23–31 |
|... of it, host-node.js (`importScripts`), the bindings and node's bootstrap | 55–60, 33–36 | 54–73, 44–60 | 22–31, 43 | |
|... from the start message, a Worker the SDK's pool booted already (`hostExec.pool`, 1) | 10–15 | 10–15 | 12–15 | |
| `npm --version` | 207–240 | 287–321 | 267–296 | 65 |
| pnpm 11 `--version` (a 16 MB ES module; changes in order: before, one-pass blob URLs, no AsyncLocalStorage for pnpm, acorn's scopes) | 3864, 2878, 2620, 2112 | 5710, 3787, 3273, 3109 | 4945, 3629, 3597, 2423 | 421 |
|... the rewrite from its cache (the next runs) | 1047 | 1373 | 1128 | |

Through the SDK (`pod.exec` with the SDK's controller on a real FS Worker, npm's tree from
the local node's npm, a 4-core Linux machine; medians of 20, ms; before → after the pool's burst, `hostExec.poolBurst`,
and host-node.js's chunks). A Worker of the pool's starts a process in 15–35 ms; what costs is a start that finds none
booted, back to back:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| `node -e 0`, 400 ms apart (the pool's Worker) | 15 → 16 | 18 → 19 | 34 → 30 |
| `node -e 0` back to back | 146 → 38 (227 → 190) | 214 → 95 (252 → 178) | 132 → 55 (160 → 139) |
| `npm run` of a script `node -e 0`, back to back | 365 → 230 | 451 → 361 | 424 → 291 |
| `npx` of a local bin, back to back | 556 → 458 | 1086 → 1001 | 747 → 652 |
| a new Worker (`pool: 0`): `node -e 0`, of it `importScripts` | 175 → 146, 86 → 61 | 200 → 169, 81 → 58 | 164 → 150, 49 → 36 |

400 ms apart, `npm run` (215, 283, 297) and `npx` (408, 907, 676) are npm's own JS: its processes find booted Workers.

An ES module of 64 KB and more is rewritten once (`src/impl-esm.js`, its rewrite cache): the next processes take its
rewrite from the AsyncLocalStorage rewrite's cache directory (`e<fingerprint>-<size>-<hash>` files there, the hash of
its path, size, mtime, ctime and inode) when its first and last 4 KB and what its imports resolve to are what they were.
One that `require()` loads (require(esm), which makes it a function of its own on the same scan's syntax, or acorn's
parse where it cannot tell; the modules of an import graph's cycle too) is made once too:
the next processes and threads take the function from there (`r<fingerprint>-<length>-<hash>` files, the ES module
rewrite's fingerprint, the hash of its URL and text, as the AsyncLocalStorage rewrite's own files are named; its imports
resolve again each time). @emnapi/core's 340 KB, which every napi-rs wasm addon's runtime loads, took 60 ms in each
process and each of its threads.

oxlint and oxfmt (the test harness's processes, `run.mjs --project` with node's lib as the SDK passes it, ms, a
project of 6 files and one of 250, each command after a first run; WebKit: medians of 3 runs). A run waited 1 s for a
thread that had loaded (napi-rs threads's hold), its threads started one after the other (oxlint 3, oxfmt 5, each
a host thread's boot and the addon's load in it: 300 ms) and each parsed @emnapi/core and resolved its runtime's modules
again. Now a thread holds its process only until it has loaded, oxlint's and oxfmt's are loaded with the addon,
together (`NAPI_THREADS_AHEAD` in `src/substitutes.js`), and a thread takes its process's module resolutions and
require()'s functions:

| | Chromium | Firefox | WebKit | native node |
|---|---|---|---|---|
| `oxlint --format unix`, 6 files: before, now | 1921, 816 | 2267, 962 | 2247, 877 | 45–66 |
| `oxfmt --check`, 6 files | 1672, 1170 | 2071, 1439 | 2058, 1130 | 100–108 |
| `oxlint --format unix`, 250 files | 2005, 1031 | 2203, 1311 | 2194, 1198 | 62–105 |
| `oxfmt --check`, 250 files | 1904, 1295 | 2296, 1520 | 2221, 1422 | 107–118 |
| `oxlint --version` | 674, 726 | 974, 968 | 824, 800 | 35–70 |
| fixture `napi/oxc` (`run.cjs`: oxlint twice, oxfmt twice) | 7525, 4869 | 8809, 4828 | 8583, 4245 | 294–358 |

The wasm bindings are not what takes the time: their Module is compiled once for the page (Chromium: 21 ms for oxlint's
12.5 MB) and posted to the threads, and on wasm their rayon pool has one thread (`--threads` does not change that).
(Once for the page: by the first process that needs it; processes started before it had it compile their own, as a
Module reaches another Worker in a message only, `packages/host-exec/README.md`.) What
is left is mostly the threads' start (3 at once for oxlint, 5 for oxfmt, which compete for the cores and the 9P server)
and the process's own. `oxlint --version` starts its two threads ahead too and gains nothing from them.

A CommonJS app's start (the same machine and harness, the project's files on its 9P mount: `test/run.mjs
--project`; ms, medians of 9 runs, 3 for jest's runs; before, after):

| | Chromium | Firefox | WebKit | native node |
|---|---|---|---|---|
| an app of 200 modules (20 packages of 10 files) | 314, 257 | 469, 368 | 404, 331 | 48 |
| jest 29 `--version` | 348, 309 | 462, 359 | 438, 359 | 69 |
| jest 29, one test file, `--runInBand`: first run | 1747, 1365 | 2515, 1889 | 2057, 1788 | 382 |
|... second run | 1298, 1044 | 2085, 1529 | 1839, 1530 | 382 |
| `npm --version`, `npx --version` (unchanged) | 246, 245 | 308, 311 | 294, 305 | 67, 68 |

A module's file is read in one round trip (`P9Vfs.readFile`: its Tgetattr and first Tread go with the open's Twalk and
Tlopen) and to the size its stat gave, without a read for the end; the CJS loader's lookups (package.json in each
directory up a module's path, a request's extensions and index files: `internalModuleStat`) are answered from the
directory's listing, read whole at the second lookup there and kept as the stat cache is (`P9Vfs.entryType`; not for
a directory with a symlink on its path). The app's 9P messages went from 3635 to 2144, jest's first run's from 20297 to
13816. npm and npx load from the release tree, without 9P: what is left is JavaScript, node's own lib compiled as they
require it (132 modules, 28–34 ms in Chromium) and theirs.

Firefox 159: spawn → first render 4.95, 5.66 s on the host
(guest: 174, 186 s), HMR 95, 106 ms (guest: 2.79, 2.87 s). There host processes' JavaScript runs
about half as fast as in Chromium (SpiderMonkey on Node's lib and webpod's bindings; the registry
requests and the 9P round trips are not slower), hence its `npm install`.

Playwright's Firefox, its own build (Juggler's), captures async stacks for every page and Worker,
where Mozilla's builds, release and Nightly alike, do so only for a page the devtools debug
(`javascript.options.asyncstack_capture_debuggee_only`, true in each; Firefox 161.0.1 here: a chain
of 50 awaits 2,000 times took 36–54 ms, 156–168 ms with that option off; Playwright's 159: 192–207
ms, 40–48 ms with `javascript.options.asyncstack` false; 200,000 awaits in a Worker: 9 ms in
161.0.1, 6–7 ms in Nightly 164.0a1, 92–101 ms in Playwright's 159, launched by Playwright or not).
 numbers were measured with them on, and the bench runs Firefox with them off since
(`BENCH_FIREFOX_ASYNCSTACK=1`: on); the host-exec harness and the e2e tests run Playwright's
Firefox as it is, which overstates Firefox's cost. In a host process they cost a lot of the awaits
themselves (`packages/host-exec/test/: 560–570 awaits per ms with them, 2,400–2,600
without; Chromium 20,000–22,000, Playwright's WebKit 15,000–18,000, native node 15,000), and a part
of what the tools do: a warm `npm install` of a Nuxt app (482 packages, from npm's cache, the
harness's project page, 4 runs) took 21.3–23.2 s in Firefox 161.0.1, 26.6–28.4 s in
Playwright's 159 and 15.5–17.1 s in Chromium 159, each launched without Playwright; through
Playwright 26.4–29.9 s in its Firefox and 17.5–19.2 s in Chromium (the DevTools protocol attached:
Chromium's `new Error` is slower then)., the machine above, Firefox 159, medians of 4 runs (`vite dev`) and of 2
(the rest), async stacks on / off; the guest's node is the same either way:

| | host, in the page | host, in an execution origin |
|---|---|---|
| `vite dev`: spawn → the port answers | 3.4 / 2.6 s | 2.5 / 2.6 s |
|... → first React render | 5.3 / 4.0 s | 4.0 / 4.1 s |
| HMR (median of 3 edits) | 78 / 73 ms | 74 / 79 ms |
| `npm ci`, 41 packages | | 5.6 / 6.4 s |
| `tsc --noEmit` | | 1.8 / 1.8 s |
| `pnpm install` (pnpm 9) | | 14.2 / 13.9 s |

Chromium the same session: spawn → first render 4.1–5.4 s, HMR 43–58 ms, `npm ci` 3.9 s, `tsc` 1.4 s,
`pnpm install` 9.4 s.

Memory:
npm install, npm ci, vite dev with HMR, vitest, then vite dev and vitest at once peak at 3.4–4.1 GB
with host mode, 8.3 GB with the guest's node (Chromium: 2.7 and 3.7 GB). An idle host process costs
17–27 MB on WebKit, 10 MB on Chromium: the page's Workers share one indexed copy of Node's lib, and
each decodes the modules its process compiles. Host processes give their memory back when they exit;
on WebKit the guest's keeps growing with the processes it runs.

AsyncLocalStorage across `await` (Chromium on the Linux machine above, 0.2.0-rc.0's engine and `node-fast`,
host processes in an execution origin, a cold pod per run with the cases one after the other; runs here vary by up to
15 %). Package managers and tsc run without it (`ACF_SKIP`), as fast as with `WEBPOD_ACF=0` (medians of 5 runs):

| | default (`ACF_SKIP`) | `WEBPOD_ACF=1` | `WEBPOD_ACF=0` |
|---|---|---|---|
| `npm ci`, 41 packages (the run's first npm) | 3.60 s | 4.28 s | 3.71 s |
| `npm install` of the vite + React fixture, npm's cache warm | 2.77 s | 3.34 s | 2.76 s |
| `tsc --noEmit` | 1.32 s | 1.53 s | 1.33 s |

Elsewhere it costs a few percent (medians of 3 runs; a process's own time, `WEBPOD_HOST_STATS`): the rewrite itself is
about 40 ms in jest with jsdom (65 sources), 60–90 ms in vitest (its ES modules' walk), the rest is the frames'
bookkeeping at run time.

| | on | `WEBPOD_ACF=0` |
|---|---|---|
| jest 29, jsdom environment: the jest process | 2.33 s | 2.12 s |
| vitest, jsdom environment: the vitest process | 3.70 s | 3.60 s |
| vite dev: spawn → the port answers | 2.36 s | 2.26 s |
| vite dev: preview → first React render | 1.47 s | 1.44 s |
| vite dev: HMR | 49 ms | 45 ms |

The rewritten sources' cache (`/workspace/.webpod/cache/acf/v<fingerprint>`) keeps sources of 64 KB and more, one file
each: a smaller one is rewritten in a few ms, less than writing its cache file costs in a cold pod (jest with jsdom wrote
68 with 8 KB as the limit, about 300 ms). A directory per version of the rewrite, its fingerprint: a hash of what makes
its output, the build's (`packages/host-exec/scripts/rewrite-fingerprint.mjs`; the ES module rewrite's files there have
theirs, `e<fingerprint>-...`), so a release that does not change the rewrites keeps the cache. A process's first write
there removes the other versions' but the most recently written one (another release's on the same workspace). Nothing
removes the files of package versions a workspace no longer has; deleting the cache is safe.

The guest's own commands on the shared workspace go through 9P under emulation, a few round trips per file: on
the bench's Angular project, BusyBox `find node_modules -type f` over its 16,205
files took 73 s and `rm -rf node_modules` 149 s, where `node -e "fs.rmSync('node_modules', { recursive: true })"` from
the same shell (a host process) took 4.9 s, and `npm ci` removes it on the host as part of its 29 s. Large trees are
better removed or walked by a host process.

A directory's walk and a WASI program's files (the test harness's processes, `run.mjs --project`, the Linux machine
above, a work tree of 2000 files in 40 directories; a command's whole time, its two node processes and the wasm's compile
included: about 450 ms of each; medians of 3 runs, of 9 for git status and rg; ms, before, after). A stat in a directory the process listed,
right after the one before it there (an entry or a few on, in readdir's order), brings the stats of the next entries in
the same round trip, 32 then up to 256 as the walk goes on: node's `readdirSync` and `lstatSync` of each entry, a WASI
program's `fd_readdir` and `path_filestat_get`; a WASI program's stats list a directory after 4 misses in a row there (git
refreshes its index in name order, without a readdir); its read-only `path_open` brings the file's attributes and first
64 KB; its readdir is one round trip. Stats here and there in a big directory fetch nothing more (20,000 entries, 3
lstats after a readdir: 0.2–1 ms each, as before):

| | Chromium | Firefox | WebKit | native |
|---|---|---|---|---|
| node: `readdirSync` and `lstatSync` of every entry | 425, 371 | 567, 392 | 484, 337 | 34 |
| `git status` (git 2.52, wasm32-wasip1) | 742, 640 | 869, 711 | 822, 653 | 91 |
| `git grep -c` | 1025, 934 | 1357, 1107 | 1194, 939 | 97 |
| `git add.` | 1890, 1867 | 2822, 2600 | 2312, 1833 | 345 |
| `git commit` | 854, 911 | 1105, 1054 | 1045, 864 | 119 |
| `rg -c` (ripgrep 16, wasm32-wasip1) | 1358, 938 | 1718, 1124 | 1560, 988 | 125 |

What is left of git's and rg's 9P traffic is mostly a round trip per file opened and git add's writes of its objects (a
temporary file written, linked to its name, unlinked: three waits each). `npm ci` and vite dev's cold start are as before.

Stats of a directory's entries that come all at once, as rimraf's `fs.promises.rm(path, { recursive: true })` makes them
(npm ci removes an existing node_modules so, each top-level entry's at once), fetch each stat once: a stat of an
entry a prefetch asked for already, its answer still on its way, prefetches nothing more. Each of them fetched the next
entries again: about 40 9P requests a file, a million for the 16k files of an Angular app's node_modules, 128 s in
Chromium (WebKit and Firefox make as many: the case below); 100k and 3.6 s now. The case rm-concurrent-prefetch (960 files)
made 81,422 requests, 6,755 now.

 has the conditions and the raw results.
