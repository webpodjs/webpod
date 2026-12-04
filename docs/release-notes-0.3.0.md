# WebPod 0.3.0: release notes

> The GitHub release's summary and its known issues, against 0.2.7 (what is new since the latest 0.2.x release):
> everything is in `CHANGELOG.md`'s "v0.3.0" section (`scripts/release/changelog.mjs`). Upgrading from 0.2.x:
> `docs/upgrade-0.3.md`.

## Highlights

- **Host mode runs most of a JavaScript project on the host.** Frameworks (next 16 dev and build, Angular, vite 8
  with rolldown under SolidStart, nuxt, SvelteKit and astro, gatsby 5, docusaurus, expo, vue-cli 5), test runners
  (jest and vitest with jsdom, V8 coverage, `node --test` and `--watch`) and package managers (yarn 4 with PnP,
  corepack, pnpm, nx) run on the host, where 0.2.x sent them to the guest; native addons load as WebAssembly
  (better-sqlite3, sqlite3, bcrypt, argon2, lmdb 2.5 to 3.x, oxlint and oxfmt, sharp, prisma's schema engine).
- **Tool packages** (`@webpodjs/tool-<name>`, `wpm`, `pod.tools`): git (with its hooks and remotes), curl, ripgrep,
  jq, SQLite, coreutils, CPython, Pyodide's Python with pip, PostgreSQL (psql, pg_dump), Valkey, PHP with Composer and
  DuckDB, built for WebAssembly, installed per project or at boot and run on the host.
- **Previews**: each preview is the root of an origin of its own, so client-side routers see the guest's paths; a
  preview waits for a server that is starting instead of showing its first 503.
- **Pods go on after their guest agent restarts**, the commands that were running ending with `AGENT_RESTARTED`.
- **Less memory on WebKit** during and after a host `npm install` (the FS Worker reuses its buffers; a garbage
  collection it started no longer waits for its next request).

## Host mode

### Frameworks and build tools

next 16 (`next dev` and `next build` with webpack: Turbopack has no WebAssembly build; create-next-app's tailwind
through its Turbopack rules, a standalone server on the host), Angular 21 and 22 (`ng build` with its persistent
cache, `ng serve`), vite 8 on rolldown's wasm build (SolidStart, nuxt, SvelteKit, astro), gatsby 5 (develop and
build, lmdb and sharp), docusaurus 3, expo (`expo start` without mDNS), vue-cli 5 (thread-loader's workers on
stdio pipes), electron's install, rspack, `@swc/html`. ES modules and `import()` are rewritten on a token scan
(about 4.6 times as fast as a parse), and the rewrites of big modules are cached.

### Test runners and coverage

jest and vitest in node and jsdom environments (`vm` contexts on the host), `@vitest/coverage-v8`, jest's v8
provider and c8 (V8's ranges and function names), `node --test` with its options and reporters, `node --watch`.

### Package managers

yarn 4 with Plug'n'Play (its loader, `yarn node`, workspaces), yarn 1, corepack (its pnpm and yarn shims), pnpm 9
to 11, pnpm 12 as `@pnpm/wasm` with `WEBPOD_HOST_PNPM_WASM=1`, nx 24 (its WebAssembly mode, its cache).

### Native addons as WebAssembly

better-sqlite3 11 to 13 and node-sqlite3 5 and 6 on SQLite's official wasm build (the instance `node:sqlite` has);
bcrypt 5 and 6 (on bcryptjs) and argon2 (on @node-rs/argon2's wasm build), hashes as the native addons'; lmdb 2.5,
2.8 and 3.x on host mode's own store, with locks across processes; oxlint and oxfmt (`@webpodjs/oxlint-binding-*`
and `oxfmt-binding-*`, built from oxc's tags); sharp as `@img/sharp-wasm32`; prisma 7's CLI with the schema
engine's wasm build on SQLite.

### Node APIs

`vm` contexts, `AsyncLocalStorage` across `await` (node 24's model), `dgram` on the pod's loopback, stdio
above fd 2, TypeScript type stripping (node 22's), `/dev` (`null`, `zero`, `random`, `urandom`, `tty`), DNS
records other than A and AAAA through the relay, JSPI (`WebAssembly.Suspending`) where the browser has it,
`module.syncBuiltinESMExports()`.

### WASI and WASIX programs

A wasm child of a host process (an executable WASI module, a tool package's command) runs on a light WASI runner, a
Worker without node's lib: about 4 MB a process instead of 48, `git --version` in 25 to 48 ms instead of 255 to 320.
Programs that import WASIX's `wasix_32v1` (abi `wasix-lite`, `docs/design/wasix-lite.md`) get processes there
(`posix_spawn`, `waitpid`, pipes, signals and their handlers), sockets on the pod's network (TCP, UDP, unix sockets,
the resolver), threads (wasi-threads, `futex`) and the files' x bits; `webpod.host.caps` says `wasixLite`, `spawn`,
`net` and `threads`.

### Speed and memory

CommonJS apps start faster (a module read in one round trip, lookups from directory listings), big ES modules
load faster, directory walks and WASI programs make fewer round trips, napi-rs threads start sooner, a chain of
`setTimeout(f, 0)` steps at node's 1 ms instead of the browsers' 4. The guest agent no longer scans every process
each 50 ms to learn whether anything watches the workspace; the FS Worker reuses its buffers.

### Fixed

- vite dev with SolidStart on WebKit no longer misses the first save after a start (an upstream race in vite's
  `fetchModule` that slow thread round trips widened; worker_threads' doorbells made them short).
- A react-router 7 build with tailwind 4 runs on the host (0.2.x's known issue): `@tailwindcss/oxide`'s
  napi-rs threads start.

## Tool packages

`wpm install <name>` in a pod (or `pod.tools.install`, `Pod.boot({ tools })`, a project's `.webpod/tools.json`)
installs a package and a launcher per command in `$HOME/.webpod/bin`, ahead of the image's programs on `PATH`. A
tool runs on the host when host mode can give it what its manifest needs (stdin, network, threads, JSPI), else in
the guest; a tool that declares its memory waits for room in `hostExec.memoryBudgetMB` (a small one, a database's
client, starts in `hostExec.memoryReserveMB` meanwhile).

| Package | Version | Commands |
|---|---|---|
| `@webpodjs/tool-ripgrep` | 16.0.0 | rg |
| `@webpodjs/tool-jq` | 1.8.2 | jq |
| `@webpodjs/tool-sqlite` | 3.54.1 | sqlite3 |
| `@webpodjs/tool-coreutils` | 0.13.0 (uutils) | coreutils and its commands |
| `@webpodjs/tool-git` | 2.56.1 | git (its local commands, hooks, aliases and remotes on the host) |
| `@webpodjs/tool-curl` | 8.23.0 | curl (HTTP, HTTPS, FTP, WebSocket) |
| `@webpodjs/tool-cpython` | 3.15.2 | python3.15, cpython (subprocess, sockets, ssl) |
| `@webpodjs/tool-pyodide` | 314.0.8 (CPython 3.14.2) | python, python3, pip (needs JSPI) |
| `@webpodjs/tool-postgres` | 19.0 (PGlite 0.6.1) | postgres, initdb, psql, pg_isready, pg_dump |
| `@webpodjs/tool-valkey` | 9.1.1 | valkey-server, valkey-cli (and their redis- names) |
| `@webpodjs/tool-php` | 8.4.28 (php-wasm 3.1.67) | php, php -S, composer |
| `@webpodjs/tool-duckdb` | 1.4.3 (duckdb-wasm 1.32.0) | duckdb |

The GPL packages' sources (git, PHP and their libraries) are in `mirrorange/webpod-tool-sources`, one directory per
package version. git, curl and CPython are WASIX programs ("WASI and WASIX programs" above).

How to install and pin them, where each runs, their commands, memory and limits: `docs/tools.md`.

## Previews and networking

- A preview on an origin of its own (the default, `https://<id>.webpodsandbox.top/`) is that origin's root.
- A preview's navigation answered 502, 503 or 504 in its port's first 20 s is retried, the preview saying that the
  server is starting (`ExposeOptions.startRetry`).
- With a relay, DNS records other than A and AAAA resolve through it (`network.dns.upstream`).

## SDK

- `pod.on("agent-restart")`; a restarted agent's pod goes on.
- Output nothing reads keeps its last 1 MiB (`outputBuffer`), `pod.exec` stops at 16 MiB (`maxBuffer`), and a
  stream's writer waits for its reader.
- `exportTar` piped into an OPFS file is right on WebKit.

## Known issues

- **Turbopack does not run on the host**: `next dev` and `next build` use webpack there; `WEBPOD_NODE=guest` runs
  them in the guest with Turbopack (slow).
- **SolidStart's first page on Firefox**: nitro answers 503 while its environment starts; the preview retries it,
  `pod.fetch` and `curl` in the pod see it.
- **Host processes: no UDP beyond the pod's loopback** (a browser has none: mDNS, QUIC), **no TLS over a stream that
  is not a socket**, and **nx in its WebAssembly mode** (no daemon, no TUI). `docs/host-exec.md`, "Known gaps".
- **pnpm 12's native binary runs in the guest** unless `WEBPOD_HOST_PNPM_WASM=1`.
- **Tool packages**: DuckDB runs one thread and does not fsync; PostgreSQL is PGlite, one backend for all
  connections (transactions do not interleave); PHP has no Fibers and its library versions are php-wasm's.
- **WebKit: a big project's build in host mode can pass the page's memory limit**: on WebKit (Playwright's, on Linux) a
  gatsby build on the host can take the page process past WebKit's 8 GB limit for an active page, which then is killed
  or stops. The memory is mostly the JavaScript heaps of the build's node processes' Workers (gatsby-worker, webpack,
  sharp); being looked into for 0.3.x.
- **Storage quotas**: WebKit (Safari, iOS, Playwright's on Linux) charges a file written through a sync access handle
  by its capacity, at least 1 MiB, then the next power of two above the furthest byte written, and gives nothing of a
  deleted file back until the page is closed. The FS Worker writes the workspace's and `$HOME`'s new files with
  `createWritable` where WebKit has it (Safari, iOS 26); iOS 18 has none, so there every file is charged so and a
  project fills its quota several times as fast (modelled for nuxt's install: 2.75 GB against 841 MB). Host mode's npm
  keeps every package's full packument in its cache in the pod's `$HOME` (`~/.npm/_cacache`), which counts too: about
  600 MiB of nuxt's install, whose tarballs are 54 MB; `npm cache clean --force` frees it (on WebKit once the page is
  opened again). Playwright's WebKit on Linux gives a top-level page about 1 GB and a cross-site frame about 100 MB,
  Safari on a Mac tens of GB (`docs/deploy.md`, `docs/design/opfs-quota.md`). A full quota is `ENOSPC`, which npm logs
  as a warning (at `--loglevel=error` only an `exit 1` without a message is left). 0.3.1 is to keep npm's packuments
  out of the persisted `$HOME` and presize the data disk's chunks.
- **The image chunk cache keeps the room it takes**: the chunks of base images that pods read are cached in OPFS
  (`webpod-chunks`, shared by all images and pods, `docs/storage.md`) and count in the origin's quota, and the cache
  does not give way when the quota is full: room that the app frees by deleting files can go to the cache, and writes
  fail with `ENOSPC`, also after an `rm`. This shows where the quota is about 100 MB (Playwright's WebKit on Linux in a
  cross-site frame: about 105 MB): a `node-fast` pod uses about 50 MB once it has booted, and reading 150 MB of its
  root image adds 22 MB of chunks. The cache is to give way to the pods' files, least recently used first, in 0.3.x.
- **A killed wasm tool can go on running** (WASI and WASIX programs on the host): WebKit's (Safari's, iOS's)
  `Worker.terminate()` does not stop a wasm loop that calls no import (Safari 27.2, iOS 26.0 and 18.6): a tool killed
  while it computes keeps a CPU core until the page is closed, and stops at its first call into the system (a file's
  read or write, its output, a sleep). Chromium lets a terminated Worker run 2 s more, in which a killed program can
  still read its stdin and write files; Firefox stops it at once. The parent sees the end at once. 0.3.1 stops a
  killed program at its next call or wait.
