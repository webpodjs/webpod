# @webpodjs/host-exec

Host mode's node: Node's own `lib/` (MIT, exactly the
image's version) on `internalBinding()` implementations of ours, one dedicated Worker per node process. The
SDK's HostExec controller starts these Workers; the design is

**Private, not published yet.** The release gets host mode only with the execution origin (step 7). Host mode is
off by default; nothing else in the repository uses this package unless `hostExec` is turned on.

| Path | What |
|---|---|
| `src/boot.js`, `src/bindings.js`, `src/impls.js`, `src/impl-*.js` | Node's bootstrap on our bindings; each binding function we have not written is a traced stub |
| `src/stack-trace.js` | V8's stack trace API (CallSites, `Error.prepareStackTrace`, `Error.captureStackTrace`) on JavaScriptCore and SpiderMonkey; how modules are evaluated so their frames name them |
| `src/impl-vm.js` | vm contexts without a new realm (below) |
| `src/impl-napi.js`, `src/impl-better-sqlite3.js`, `src/impl-lmdb.js`, `src/impl-parcel.js`, `src/impl-sharp.js` | native addons (`process.dlopen`): their wasm builds, or bindings of our own (docs/host-exec.md, "Native addons") |
| `src/acf-frame.js`, `src/acf-rewrite.js`, `src/acf-scan.js`, `src/impl-acf.js` | AsyncLocalStorage across await (below) |
| `src/host-lock.js` | the file locks host processes take where every process of the pod sees them (SQLite's, lmdb's write lock): symlinks to their owner, taken over when the owner is gone |
| `src/p9-vfs.js` | 9P2000.L client and the synchronous VFS over it; the mount table |
| `src/spawn-route.js` | where a child process runs: another host node, or the guest |
| `src/ro-tree.js` | the read-only tree mounted at `/` under the 9P mounts |
| `src/pipe.js` | the stdin pipe in a SharedArrayBuffer |
| `src/worker.js` | the Worker entry (protocol below) |
| `node-version.json` | the node this is built for: version, the image, the source tarball's sha256 |
| `node-ref/bindings.json` | the data of that node's internal bindings (constants, option tables, error maps) |
| `test/` | the browser tests: an in-memory 9P server, a small controller, the cases |

Sockets go to the pod's net Worker (`src/net-client.js`, packages/net-worker/README.md "Host sockets"), servers
too: the page's connections to a listening process (pod.fetch, previews, their WebSockets) and the guest's to
`localhost:<port>` (through the agent) reach it (step 5, "Worker protocol" below). Unix sockets connect host
processes with each other (`src/unix-socket.js`), not with the guest's. `fs.watch` takes the FS Worker's event stream of each mount (below); `fs.watchFile` polls stat over 9P. ES modules load from blob: URLs (one of 64 KB and more rewritten once: its rewrite is kept in the ACF cache's directory as `e<n>-...`, `src/impl-esm.js`; what the rewrite changes, a module's specifiers, `import()` calls and `Function` callees (a CommonJS module's or a script's `import()` calls too), is found by a scan of its tokens, `esmScan` in `src/acf-scan.js`, about four times as fast as acorn's parse, which takes over where it cannot tell, and always with `WEBPOD_ESM_SCAN=0`; `test/esm-corpus.mjs` checks it against acorn's AST on a corpus); the Service Worker loader of design §6 replaces
`host.importModule` / `host.moduleUrl` in `src/worker.js` later. Module graphs with cycles are unsupported until then.

Stacks follow V8's API on every engine (`src/stack-trace.js`). A CommonJS module is evaluated as
`(function (exports, require, module, __filename, __dirname) { <source>\n})` named by its file (`//# sourceURL`), so its
lines keep their numbers (the Function constructor put them two lines down); V8 still sees eval code, so the functions
in `Error.prepareStackTrace` get CallSites that name the file (`getFileName()`, `isEval()` false; an ES module's
blob: URL becomes its URL). JavaScriptCore and SpiderMonkey never call `Error.prepareStackTrace`: the engine's stack,
captured when an error is made, is parsed into CallSites and formatted by node's PrepareStackTraceCallback the first
time `error.stack` is read. On SpiderMonkey that is `Error.prototype.stack`'s getter, for every error; on
JavaScriptCore, whose errors get their stack as an own value, the error constructors are wrapped (errors the engine
throws keep JSC's string). JavaScriptCore gives code made by eval no location at all: there the project's own modules
(not under `node_modules`) are loaded as blob: scripts instead, about 0.6 ms more each (all of an npm install's
modules would add 0.5 s).

`require()` of an ES module (Node 22.12+'s require(esm), `process.features.require_module`) cannot use the realm's module
engine, which evaluates only asynchronously: `src/impl-esm.js` loads such a graph itself, synchronously (node's
`importSyncForRequire`, reached through `loadESMFromCJS`). Each module is compiled to a generator whose first step
instantiates it and whose second evaluates it; its import bindings are getters of the scope it runs in, so they are
live. Node's rules hold: a `"module.exports"` export is what require() returns, a default export gets the
`__esModule` facade, a graph with top-level await is `ERR_REQUIRE_ASYNC_MODULE` before anything in it runs (a later
`import()` loads it as usual), and a cycle through require() is `ERR_REQUIRE_CYCLE_MODULE`; the `module-sync` export
condition and `--no-experimental-require-module` are node's lib's own. Both ways share instances: a module require()
loaded is imported as a facade over its namespace (`import()` returns the namespace itself), and every module the
realm loads is behind a small wrapper that records its namespace once evaluated, for a later require().

## vm contexts

`vm.createContext`, `runInContext`, `runInNewContext`, `Script` (one Script in many contexts), `compileFunction` with
`parsingContext` or `contextExtensions`, `vm.constants.DONT_CONTEXTIFY` (`src/impl-vm.js`): a Worker has no second realm,
so a context is its sandbox behind a Proxy, its globalThis, and its code runs inside `with` (jsdom with `runScripts`,
happy-dom, jest's node and jsdom environments, node's own getInternalGlobal). The sandbox's properties come first (its
prototype chain too, as V8's interceptors; one whose value is the sandbox reads as the global), then the ECMAScript
built-ins; writes and definitions go to the sandbox. A script's top-level `var` and function declarations are the
sandbox's properties, its `let`, `const` and `class` the context's own bindings, kept from one script to the next. The
name `eval` is the context's (an indirect eval runs in it); a direct `eval(...)` stays direct, and so is `Function`: code
it makes sees the context, and a sloppy one called without a receiver gets the context's global (`Function("return
this")()`, as lodash and core-js find the global). It is no isolation: the built-ins are this realm's (`[] instanceof
vm.runInNewContext("Array")` is true, a change to `Array.prototype` in a context is seen outside), a sloppy function of
the context's scripts called without a receiver gets this realm's global, and a function's `.constructor` is this realm's
`Function`. A name nothing defines reads as undefined (no ReferenceError), a strict script's assignment to one goes to
the sandbox, and a top-level `var` can be deleted. Unsupported (the fallback): `vm.SourceTextModule` and
`vm.SyntheticModule` (`--experimental-vm-modules` runs in the guest), `microtaskMode: 'afterEvaluate'`, and `timeout`
(nothing can stop a running script).
`test/run.mjs --project <dir> <cmds.json>` runs commands of a project with its node_modules (jsdom, jest, vitest) in host
mode and natively and compares them.

## AsyncLocalStorage

Node 24's model on node 22's lib (`src/impl-acf.js`): `--experimental-async-context-frame` is on, so AsyncLocalStorage
keeps its stores in an AsyncContextFrame that timers, nextTick, queueMicrotask and AsyncResource carry themselves. What V8
does there is done here: the frame is a variable (`internalBinding('async_context_frame')`), `Promise.prototype.then`
binds its callbacks to the frame it was called in (`src/acf-frame.js`, before node's primordials take it), a binding's
request or handle calls back in the frame it was made in, and since an async function resumed from an await calls no
`then()`, sources are rewritten (`src/acf-rewrite.js`): each `await` sets the frame it was in once its operand was
evaluated again, and so do `catch` and `finally` after an await that threw and `for await` after each of its own awaits,
as in node and without a microtask more (an async generator resumes in the frame of the `next()` that resumes it, as in
node). CommonJS, ES modules, scripts, vm code, the Function constructor and `eval("...")` string literals (webpack's
eval devtools) are rewritten as they load, node's own lib at build time. What to rewrite is found by a scan
(`src/acf-scan.js`: tokens, brackets and the little of the grammar an await's operand needs, about seven times faster
than acorn's parse; where it cannot tell, it gives up and acorn parses); an ES module's by the same scan, or a walk of the AST
its loader has where it parsed. `test/acf-corpus.mjs` checks on a corpus that the scan's text is acorn's, to the byte. A source whose
rewrite would not compile runs as it is. Some packages' big files are not rewritten at all (`SKIP_FILES` in
`src/impl-acf.js`, each with why: TypeScript's compiler). Rewritten sources of 64 KB and more are cached by path, size
and a hash of the text under `$WEBPOD_ACF_CACHE/v<fingerprint>` (default `/workspace/.webpod/cache/acf`, `0`: no cache;
the fingerprint, of what makes the rewrite's output, is the build's: `scripts/rewrite-fingerprint.mjs`; a process's first
write there removes the other versions' directories but the most recently written one). `WEBPOD_ACF=0` turns it all off; a process whose main script
(its real path) is npm's, npx's, yarn's, pnpm's, corepack's or tsc / tsserver (`ACF_SKIP`, `src/acf-frame.js`) runs
without it, unless `WEBPOD_ACF=1`. `WEBPOD_ACF_SCAN=0` parses every source with acorn. `WEBPOD_HOST_STATS` reports the
rewrite (`acf`: sources scanned, parsed, walked, from the cache, skipped; bytes, ms). `test/bench` (`run.mjs --project
test/bench test/, after `node test/) measures it: a big module loaded cold and from the
cache, await and then() throughput, vm lookups.

## Build

```sh
npm run build -w @webpodjs/abi -w @webpodjs/host-exec # also part of the root npm run build
```

The build takes Node's source from `$NODE_SRC` (an unpacked `node-v<version>` tree) or downloads the release
tarball of `node-version.json` (about 50 MB), checks its sha256 and keeps what it needs outside the repository,
once per version: `~/.cache/webpod/node-src/v<version>` (`$XDG_CACHE_HOME/webpod`, or `$WEBPOD_CACHE_DIR`, when set),
so `git clean` does not drop it. When the download fails (offline), the build prints how to put the source in place
by hand (`NODE_SRC=...`) and skips this package with a warning, so the root `npm run build` and the other packages
go on; with `CI` or `WEBPOD_HOST_EXEC_STRICT=1` set it fails instead. It fails when the pins disagree: the
image in `images/node/source`, the version in the source's `src/node_version.h` and the node that dumped
`node-ref/bindings.json` must all be the one in `node-version.json`.

zlib's inflate (zlib 1.3.1, its release tarball checked against a pinned sha256 and cached the same way, in
`zlib-src/`) and SHA-512's compression function (`wasm/sha512.c`) are compiled to wasm with `clang --target=wasm32`
(`scripts/wasm-codecs.mjs`, `wasm/`; the results cached in `host-exec-wasm/`) and embedded in `host-node.js`: an npm
install's inflate and integrity checks then take about a third of pako's and the JS SHA-512's time. Without
clang's wasm32 target (and `wasm-ld`) or the tarball the build goes on with the JS codecs and a warning;
`WEBPOD_HOST_EXEC_STRICT=1` fails instead (a release build should have them). brotli 1.1.0 and zstd 1.5.7 (the
versions node 22 has; their release sources as they are, pinned and cached the same way) are compiled whole into
`dist/brotli.wasm` and `dist/zstd.wasm`, files of their own that the controller fetches for a process when it first
uses `zlib.brotli*` / `zlib.zstd*` (about 0.8 and 0.5 MB, `asset`s, below); without them those fall back. `WEBPOD_CLANG`, `ZLIB_SRC`, `BROTLI_SRC`,
`ZSTD_SRC` override the compiler and the sources.

`node:sqlite` and better-sqlite3's binding run on SQLite's official wasm build as it is published: `sqlite3.wasm` of the
devDependency @sqlite.org/sqlite-wasm (SQLite 3.54.1, node 22.23.5's), its sha256 pinned in `scripts/build.mjs`
(`src/sqlite-wasm.js` implements that build's imports), copied to `dist/sqlite3.wasm`; no compiler is involved.

To move to another node: change `images/node/source`, then `node-version.json` (version, image, tarball URL
and sha256 from nodejs.org's `SHASUMS256.txt`), then on exactly that node run `npm run gen-ref -w @webpodjs/host-exec`
and compare the binding functions it lists with ours.

`dist/`: `worker.js` with its modules (`p9-vfs.js`, `pipe.js`, `spawn-route.js`, `ro-tree.js`, `wasm-gc.js`, `mem-report.js`, `abi/`),
`host-node.js` (the bindings, classic script, 0.9 MB) and its chunks (`host-node-<name>.js`, listed in
`host-node-chunks.json`, below), `node-lib.json` (Node's lib, 8.6 MB), `node-ref.js`, `sqlite3.wasm`,
`brotli.wasm` and `zstd.wasm` (0.9, 0.8 and 0.5 MB, fetched for a process when it first uses one: `asset`s, below),
`LICENSE.node` (Node's LICENSE as released) and `THIRD_PARTY_NOTICES.md`.

**Chunks**: what few processes use is not in `host-node.js`, which every Worker parses at its start, but in
files of its own that a process loads when it first needs one (`src/lazy.js`): pako (zlib's deflate; inflate is the
wasm build), V8 coverage (`src/coverage.js`), prisma's engine script and the bindings `process.dlopen` loads (lmdb,
better-sqlite3, node-sqlite3, parcel, sharp, bcrypt and argon2, extract-zip), 0.44 MB of the 1.3 MB. A chunk is the
function of what its source file imports, which returns what it exports, evaluated in the global scope: it sees no
other name of `host-node.js`. `scripts/build.mjs` (4b) checks that boundary with acorn (`scripts/chunk-scope.mjs`): a
chunk that uses a name of `host-node.js`'s scope without importing it, imports one that is not there, or a file of
`host-node.js` that imports a chunk's file fails the build; `test/chunks.test.js` loads each chunk alone with its
imports only. A chunk is an `asset` (below): the page gives it, and the SDK's controller fetches every chunk ahead once
the first Worker booted and the page is idle (not on constrained devices), so a process that first needs one offline
has it. **The files to ship**: every `host-node-*.js` of `host-node-chunks.json`, next to `worker.js`. The npm package
has `dist/` whole (`files`), `deploy/webpodexec-top/build.sh` copies a release's package `dist/` whole per version (an
older version from its own release), the Vite plugin serves the package's `dist/` as `host-exec/`, and
`scripts/release/build-assets.sh` fails a release whose package lacks one; the SDK's `HOST_CHUNKS`
(`packages/sdk/src/host-exec/protocol.ts`) must list the same files (its test compares them).

## Tests

```sh
npx playwright install chromium webkit
npm run test:browser -w @webpodjs/host-exec # BROWSERS=chromium,webkit,firefox to choose
node packages/host-exec/test/run.mjs --native # the same cases on the local node: checks the expectations
node packages/host-exec/test/serdes-native.mjs # src/impl-serdes.js against the local node's V8: same bytes, reads both ways
node packages/host-exec/test/wasm-gc-native.mjs # src/wasm-gc.js's sliced wasm waits against the module as it was
node packages/host-exec/test/run.mjs --serve 8124 # then open http://localhost:8124/test/page.html?only=eval,cjs
sh packages/net-worker/build.sh # for the next two
node packages/host-exec/test/run.mjs --net # host sockets through a net Worker (--no-internet: no registry cases)
node packages/host-exec/test/run.mjs --npm [dir] # npm install --ignore-scripts of a fixture, node_modules vs native npm
```

`--net` (`test/net-cases.js`): a net Worker without a guest; every host process gets a host socket. A local
HTTP origin under a name only the browser maps to loopback (`hx.test`: Chromium's resolver rules, Firefox's
localDomains, WebKit through the resolver proxy of packages/e2e), so host mode reaches it as it would a real
host: dns.lookup (fake IPs, localhost), HTTP GET / POST, node's fetch, a 5 MB download, a deny route (HTTP 502,
HTTPS reset), loopback refused, raw TCP refused without a relay, HTTPS to registry.npmjs.org, and TLS servers
(https, tls, http2's with allowHTTP1) that the page and a host client of the pod's localhost reach: the client
checks the server's certificate as native node does (the same outputs), a server that requires a client
certificate fails the handshake, and TLS to a plain server there is refused.
`--npm` packs the local npm into a read-only tree, installs the fixture with native npm (empty cache) and in
host mode (empty cache, then from the cache), and compares `test/hash-tree.cjs` of both node_modules (types,
modes, nlink, sha1; the lockfile). `PW_IGNORE_HTTPS_ERRORS=1` behind a TLS-inspecting egress gateway.
The 9P server of these tests is in memory: their timings are not those of the FS Worker on OPFS.

`test/cases.js`: `node -e` / `-p`, stdin, scripts, exit codes (exit, exitCode, uncaught exceptions and
rejections, handlers), CommonJS, ES modules (TLA, `import()` from CommonJS, `"type": "module"`, exports maps, extensionless files), require(esm),
fs over 9P (sync, callbacks, promises, streams, symlinks, binary data, opendir), fs.watch (files, directories,
recursive, another process's changes, fs.promises.watch) and fs.watchFile, process, timers and their order, child
processes (spawnSync with input, spawn, a child seeing the parent's writes, fork and stdio 'ipc' with json and
'advanced' serialization, large messages, disconnect from either side, the child's exit), v8.serialize, zlib and crypto. CI runs them in
Chromium and WebKit (`.github/workflows/e2e.yml`, job `host-exec`).

The 9P server of the tests is `test/p9-mem.js` (in memory, the FS Worker's ring layout, generation word and event
stream), so
the tests do not depend on the FS Worker's wasm build. Against the real FS Worker host sessions (step 1) the
SDK's tests take over.

## Worker protocol (1)

A classic Worker: `new Worker(".../dist/worker.js")`. It loads `host-node.js`, `node-ref.js` and
`node-lib.json` from its own directory, which must be served with COOP/COEP (SharedArrayBuffer, Atomics.wait).

A wasm child (runner `"wasi"`) is a classic Worker of `dist/wasi-worker.js` instead, next to it: no node lib, no
`host-node.js`. The same `boot` (its `mounts`, `ctl`, `pids`, `memory`, `tree`, `wasmModules`; no `sources` or `net`) and
`start`, whose `argv` is the program's (`argv[0]` included), `wasm` its module's path and `memoryMB`, `what` the memory its
tool's manifest declares; it reports `out`, `exit` (a trap: signal `SIGABRT`; a write after `out-closed`:
`SIGPIPE`), `fallback` (imports other than WASI preview1's), `stdin-want`, `wasm-module` and `reserve` (before the program
starts, answered in `ctl` as a node process's: an error is its exit 75), nothing else: it has no children, sockets or
signal handlers. Its ctl needs a few hundred bytes (a reserve's answer).

A WASIX program (one that imports `wasix_32v1`) runs on a thread of its process: the process's Worker reports
`{ type: "wasix-thread", tid, port }`, and the controller boots another `wasi-worker.js` Worker (its own sessions, as a
node thread's) and starts it with `{ type: "start", wasixThread: true, pid, ppid, uid, gid, port }`; it ends with the
process, or at the process's `{ type: "thread-end", tid }`. The process sends it the program on `port`, and reports what it
sends back: also `signals` (once the program has a signal callback: its owner then sends it `signal` for them, as to a
node process with handlers) and `tty`.

Controller -> Worker:

- `{ type: "boot", protocol: 1, mounts, ctl, pids?, cpus?, tree?, sources?, net?, wasi?, options? }`, answered by `{ type: "booted" }` or
  `{ type: "error", message }`. A pre-warmed Worker is one that has booted and waits for `start`.
  - `mounts`: `[{ prefix: "/workspace", session: { memory, req, rep, gen?, eventSeq? }, events? }]`, one 9P session
    each: the request ring at byte `req` and the reply ring at byte `rep` of `memory` (`@webpodjs/abi` rings), and
    `gen` the byte offset of the generation word the server bumps when another client changed the tree (no
    `gen`: nothing is cached).
    `events` (transferred): the session's event stream, the FS Worker's `{ type: "events", events: [{ origin, type:
    "create" | "modify" | "delete", path, dir? }], seq? }`, every origin and this session's own changes, paths
    under `prefix`; `fs.watch` reports them with inotify's semantics. Without it `fs.watch` under that mount is
    ENOSYS. `eventSeq`: the byte offset of an Int32 the server increments before it posts an events message, that
    message's `seq`; a watch then skips the changes made before it started (without it, those still in flight reach
    it).
  - `ctl`: a SharedArrayBuffer of 8 bytes plus the largest spawnSync result (spawnSync below).
  - `pids`: a SharedArrayBuffer whose Int32 [0] is the next pid; children take theirs with `Atomics.add`. Its Int32 [1],
    when there (8 bytes), is the controller's session, a random number not 0: a file lock's owner of another session
    (the page reloaded, its pids counted again) is gone (src/host-lock.js).
  - `cpus`: what `os.cpus()`, `os.availableParallelism()` and `navigator.hardwareConcurrency` report (the SDK's: the
    device's cores within its process and thread limits); without it the Worker's `navigator.hardwareConcurrency`.
  - `tree`: the read-only tree at `/` (format in `src/ro-tree.js`); without it `/` has only
    `/usr/local/bin/node`.
  - `sources`: a SharedArrayBuffer holding `node-lib.json`'s bytes (UTF-8), fetched once by the controller and
    shared by every Worker; without it the Worker fetches `node-lib.json` itself.
  - `net`: a MessagePort to the net Worker (transferred), whose other end the controller gave the net Worker as
    `{ type: "host-socket", id, port }`; without it sockets are unsupported.
  - `wasi`: true when the controller starts children of runner `"wasi"` (below): the process's wasm children may
    route there.
  - `options`: `msize`, `pipeline` (default true), `clientSpinUs`, `batchTurns`, `debug`.
- `{ type: "start", argv, env, cwd, pid, ppid, uid?, gid?, umask?, stdin, port?, tty?, size?, stdinDemand?, detached? }`: `argv[0]` is
  node's path; `stdin` a pipe (`src/pipe.js`) or null (EOF). With `port` (a child process) stdio and the exit go to the
  port, otherwise to the controller. The guest shim's processes (the SDK's HostSpawn bridge) also pass `tty`, which of
  fds 0-2 are terminals (`[bool, bool, bool]`: node makes those `tty.ReadStream` / `tty.WriteStream`, `src/impl-tty.js`),
  `size` (`{ cols, rows }`, the terminal's) and `stdinDemand: true` (below). `ipc` (a child forked with a channel): the fd
  of node's IPC channel (`NODE_CHANNEL_FD`, which node's bootstrap opens), carried on `port` (below). `detached` (a
  child spawned with `detached: true`): its `exit` (or `fallback`) is followed by `{ type: "detached-exit" }` to the
  controller, which reaps it so once its parent is gone (a detached child does not end with its parent).
- After `start`: `{ type: "signal", signal }` (a number) runs the process's handlers of that signal (`process.on`);
  `{ type: "child-exit", pid, signal }`: a node child of the process ended by another process's kill (kill-pid);
  `{ type: "resize", cols, rows }` changes the terminal's size and delivers SIGWINCH (`'resize'` on a TTY stdout);
  `{ type: "out-closed", fd }` (1 or 2): that stream has no reader any more, later writes fail with EPIPE.
- A signal the process has no handler for is the controller's: `terminate()` (the default action of every signal
  but SIGCHLD, SIGCONT, SIGURG and SIGWINCH, which are ignored).
- At any time (before `start` too): `{ type: "mem", id }`, answered by `{ type: "mem", id, report }` when the Worker's loop
  gets to it: `report` is `{ warm? | pid, ppid, argv | tid, name, uptimeMs, heap, memories,
  webWorkers }`, `memories` its `WebAssembly.Memory` objects alive, each `{ label, origin: "new" | "instance" | "import",
  shared, initial, maximum, bytes }` (the SDK's `pod.hostExec._memReport()`).

Worker -> its owner (the port, or the controller):

- `{ type: "out", fd: 1 | 2, data: Uint8Array }` (transferred), then `{ type: "exit", code, signal: null }`
  after every `out`.
- `{ type: "fallback", reason, rerun }` instead of the exit: an uncaught
  `ERR_WEBPOD_HOST_UNSUPPORTED` (what host mode cannot do: an addon without a substitute,...), or an uncaught error whose
  `cause` chain has one (napi-rs loaders rethrow "Cannot find native binding" over copies of their attempts' errors).
  `rerun` is true when the process had no side effect yet (no output, no file system change, no child, no socket): it
  may run again from the start on regular node. Otherwise the owner ends it (the SDK: exit code 70).
- `{ type: "signals", signals: [number] }`: the signals the process has handlers for, whenever that changes.
- `{ type: "tty", fd, raw }`: `setRawMode` of a terminal fd (the owner sets the terminal).
- `{ type: "stdin-want", bytes }` (with `stdinDemand`): a read of fd 0 found the pipe empty and waits for up to
  `bytes`; the owner hands stdin over only as it is read (the shim's terminal or pipe keeps the rest).

Worker -> controller (child processes, design §8):

- `{ type: "spawn", pid, ppid, runner: "node" | "wasi" | "guest", argv, file, env, cwd, stdio, stdin, port, ipc?, detached?, wasm? }`: start it;
  `port` (transferred) is the parent's, and the child's `out` / `exit` go there. `ipc`: the child has an IPC channel
  at that fd (fork, stdio `'ipc'`), the controller passes it on in `start`. Its bytes go both ways on `port` as
  `{ type: "ipc", data }` (transferred), and `{ type: "ipc-end" }` when a side closes the channel; node's lib frames
  them (lines of JSON, or `'advanced'`: a length and V8 serializer bytes, `serdes` in `src/impl-serdes.js`). The
  child's exit ends the parent's side of the channel, after the data the child sent before. A child with a channel
  that would run in the guest is HostUnsupported for the parent (the fallback below), and so is sending a handle. A node child gets `stdin`
  (its pipe, which the parent writes); for a guest child the parent sends `{ type: "stdin", data }`,
  `{ type: "stdin-end" }` and `{ type: "kill", signal }` on the port.
- `{ type: "spawnSync",...the same without port, stdin, input, timeout, maxBuffer, killSignal }`: the parent
  blocks until the controller writes the result into `ctl`: from byte 8 a u32 length, that JSON
  `{ pid, status, signal, error, segs: [[kind, length]] }`, then the segments (kind 1 / 2 the pipes, -1 / -2
  output to write to the parent's own stdout / stderr), then stores 1 in Int32 [0] of `ctl` and notifies it.
- `{ type: "reap", pid }` (a child the parent saw exit) and `{ type: "kill", pid, signal }` (a node child):
  terminate that Worker.
- `{ type: "guest-which", candidates }` (a program the route did not find on the host, before it goes to the guest):
  the process blocks until the controller writes `{ found }` into `ctl`, whether one of the paths (those its `PATH`
  makes of the name, in order) is a file with an x bit in the guest; none: the spawn fails with ENOENT, as node's.
- `{ type: "kill-pid", pid, signal, signum }` (process.kill of a pid that is not the process's child; `signal` a
  name, null for 0 or a signal host processes do not take): the process blocks until the controller writes `{ errno }`
  into `ctl` (as for listen), kill(2)'s answer: a process of the controller's table gets the signal (a node child's
  parent then gets `{ type: "child-exit", pid, signal }` after `start`, its exit by that signal), a pid above the host
  ones that none has is ESRCH, any other the guest's kill(2) with the uid the controller started the process with
  (docs/agent-protocol.md, Kill).

Worker -> controller (servers, design §7.2):

- `{ type: "listen", address, port, uid }` (tcp_wrap's listen; port 0: any): the process blocks until the
  controller writes `{ port, req }` or `{ error }` (a negative errno: EADDRINUSE, EACCES, ENOTSUP) into `ctl` as for
  spawnSync (u32 length and the JSON from byte 8, then 1 in Int32 [0]). The controller registers the port on the
  net Worker for the process's host socket and has the guest's agent hold it (docs/agent-protocol.md "Host
  listen"); connections then arrive on `net` as `{ type: "accept", id, port }` (packages/net-worker/README.md).
- `{ type: "unlisten", req }`: the server closed.

Worker <-> controller (unix sockets between the pod's host processes, `src/unix-socket.js`):

- `{ type: "unix-listen", key }`: the process listens on a unix socket (pipe_wrap's listen), blocking on `ctl` as for
  `listen` until the controller writes `{ req }` or `{ error }`. `key` is the socket file's real path (bind made the
  file with Tmknod, `S_IFSOCK`; an existing path is EADDRINUSE) or an abstract name starting with `"\0"` (no file).
  The newest listener of a key takes its connections. `{ type: "unix-unlisten", req }`: the server closed (its file
  is removed then, as libuv does).
- `{ type: "unix-connect", id, key }` (after a stat: no file is ENOENT, a file that is no socket ECONNREFUSED), answered
  on the Worker's own channel by `{ type: "unix-connected", id, cid, port }` or `{ type: "unix-connected", id, error:
  "ECONNREFUSED" }` (no host process listens: a socket made in the guest cannot be reached). The listener gets
  `{ type: "unix-accept", req, cid, port }`: the two ports are one MessageChannel, the connection's bytes go from one
  Worker to the other: `{ type: "data", data }`, acknowledged with `{ type: "ack", bytes }` once the reader's handle
  took them (a paused reader takes none: at most 256 KiB are unacknowledged, later writes wait, in `writeQueueSize`,
  and complete asynchronously; `{ type: "held", on }` says when a writer has bytes waiting), `{ type: "end" }` (FIN;
  the other way stays open) and `{ type: "reset" }` (close(2) with unread data). A process closes its connections as
  it exits; `{ type: "unix-close", cid }` tells the controller it closed one.
- `{ type: "unix-gone", cid }`: the process at the other end is gone (killed: nothing came from it). As the kernel
  closes its socket: ECONNRESET when it had not taken what was sent to it or had bytes waiting to send, else EOF after
  what it sent.

Worker <-> controller (UDP between the pod's host processes, `src/udp-socket.js` and `src/impl-udp.js`):

- `{ type: "udp-bind", family, address, port, reuse, v6only }`: a socket bound, blocking on `ctl` for `{ sid, port }`
  (port 0: the controller's pick, 32768 to 60999) or `{ error }` (EADDRINUSE: the port is another socket's on an
  overlapping address and not both `reuse`; EADDRNOTAVAIL: an address other than the wildcard or the loopback).
  `{ type: "udp-close", sid }`: closed (a process closes its sockets as it exits; a retired Worker's go with it).
- `{ type: "udp-send", sid, family, address, port, data }` (`data` transferred; the pod's loopback only, the Worker
  fails others itself): the controller hands it to the socket bound there, `{ type: "udp-message", sid, data, from:
  { address, family, port } }` (one bound to the address before one bound to the wildcard; the last bound of several;
  a dual-stack socket's IPv4 senders as `::ffff:` addresses), or drops it when there is none, as UDP does. A sid is
  its own Worker's (another's send or close of it is dropped), and the controller delivers to the loopback only.

A process blocked in a synchronous call (execSync, spawnSync) takes no connection meanwhile: a child that connects to
its parent's socket waits for the parent, as with node.

Worker -> controller (worker_threads, `src/impl-worker.js`):

- `{ type: "thread", tid, name, env, execArgv, cwd, envPort, port, threadIds, bcPrefix, shareEnv? }` (`envPort` and
  `port` transferred): start thread `tid` of this process. The controller boots another Worker with boot's
  `thread: { tid, name }` (node's switches for a thread that does not own the process state, and
  `internal/main/worker_thread`) and its own 9P sessions and host socket, then starts it with the process's pid and
  ppid, `argv` `[execPath,...execArgv]`, `env` (null: SHARE_ENV, the `shareEnv` store), `cwd`, `port` and start's
  `thread: { envPort, threadIds, bcPrefix, shareEnv? }`. Node's own JS then talks over `envPort` (LOAD_SCRIPT, the
  public port, stdio, errors); the thread's direct writes to fds 1 and 2 (`{ type: "out" }`) and its end
  (`{ type: "exit", code }`) go to `port`, the parent's.
- `{ type: "thread-end", tid }`: the thread ended (its exit, `terminate()`): retire its Worker. The process's own
  end ends its threads.

Worker -> controller (a wasm build next to the Worker that a binding needs synchronously, `host.codecWasm`):

- `{ type: "asset", name }`: `name` is one of the SDK's `HOST_ASSETS` (`sqlite3.wasm`, `brotli.wasm`, `zstd.wasm`, and
  host-node.js's chunks, `HOST_CHUNKS`). The Worker cannot fetch it (its CSP is `connect-src 'none'`): the controller
  fetches the file next to `workerUrl`, once for the page (the chunks ahead, too), while the process blocks on `ctl` as
  for `listen`, until it writes `{ size }` and the bytes after it, or `{ error }` (another name; a failed request, as
  `<url>: HTTP 404`; bytes larger than `ctl`: the binding falls back, a chunk's process too, or its call throws
  `ERR_WEBPOD_HOST_UNSUPPORTED` after an effect, naming the file and its URL). The Worker compiles a wasm build's
  bytes and reports the Module (`wasm-module`), so the Workers booted later have it.

Worker -> controller (what node's crypto does synchronously and WebCrypto only asynchronously, `src/impl-crypto.js`):

- `{ type: "crypto", calls: [{ op, args }] }`: createSign / createVerify, `crypto.sign` / `verify` without a callback,
  generateKeyPairSync, publicEncrypt / privateDecrypt, diffieHellman. The controller runs the calls in order on its
  own `crypto.subtle` while the process blocks on `ctl` as for `listen`, until it writes `{ results }` or
  `{ error: { name, message } }` (the failed call's). `op` is one of importKey, exportKey, generateKey, sign, verify,
  encrypt, decrypt, deriveBits; an argument `{ ref: i, part? }` is call i's result (a CryptoKey, or a key pair's
  `publicKey` / `privateKey`), so an import and its use are one round trip. Results: ArrayBuffers as `{ b64 }`, JWKs
  and booleans as they are, CryptoKeys null (they stay with the controller, which may keep imported ones: the SDK's
  keeps the last 32 by their bytes and parameters). The asynchronous paths (generateKeyPair, `crypto.subtle`) use the
  Worker's own WebCrypto.

Reserved for later steps: `fallback` (`{ type: "fallback", reason, rerun }`, design §11.3), `net-connect`,
`wasm-module`.

## Threads

`worker_threads` (`src/impl-worker.js`): each thread is a host Worker of its own (above), cold started (about 170 ms;
the pre-warmed Workers are main threads). `isMainThread`, `threadId` (one counter per process), `workerData`,
`parentPort`, `eval`, ES module workers, `terminate()` (exit code 1), `process.exit()` in a thread, uncaught errors
(node's `error_serdes`, on `internalBinding('serdes')`), stdio (node's worker stdio), `SHARE_ENV` (one environment in
a SharedArrayBuffer store), and the thread's fs, sockets and child processes as the main thread's.
`internalBinding('messaging')`: a port whose peer is in another thread wraps a MessagePort of the realm and two
mailboxes (SharedArrayBuffers, one each way, growing up to 16 MiB). What `v8.serialize` can write (no transfer list,
no ports, no SharedArrayBuffer) goes into the peer's mailbox with a doorbell: the reading thread's counter, which it
waits on with one `Atomics.waitAsync` for all its mailboxes (a realm message between Workers takes about 0.2 ms each
way on WebKit and Firefox; JavaScriptCore can lose a waitAsync's wake-up, so there a realm message follows too, one at
a time per mailbox); the rest goes as the realm's structured clone (SharedArrayBuffers shared, `Atomics.wait` / `notify` across threads; transferred
ArrayBuffers move; ports go along); sequence numbers keep both in order. So `receiveMessageOnPort` returns what is in
the mailbox even while the realm can deliver nothing: a thread blocked in `Atomics.wait` that then reads the answer
synchronously (esbuild-wasm's `transformSync`, node's `module.register()` hooks thread, piscina / tinypool with
`useAtomics`). What the parent sends on a new thread's environment port before its start (node's `LOAD_SCRIPT`, with
the thread's public port) goes with the start, so a thread starts even when its parent blocks right away. A
thread's exit waits (2 s at most) for the realm messages it sent before it on other ports. `BroadcastChannel` is the
realm's, under a prefix per process (no other pod or tab shares it).

- What goes on the realm port (a transfer list, a SharedArrayBuffer, a message over 16 MiB) is not there for
  `receiveMessageOnPort` while the thread is blocked; the mailbox's later messages wait for it (order).
- Firefox (not a first-phase browser) does not deliver a SharedArrayBuffer over a MessagePort between Workers
  (`messageerror`): only `workerData` and the start's messages carry one there.
- `resourceLimits` are ignored (`getResourceLimits()` is zeros), `worker.getHeapSnapshot()` is unsupported, and
  `loopIdleTime` / `performance.eventLoopUtilization` of a thread are 0.
- Threads do not count against the controller's `maxProcesses`; `hostExec.maxThreads` (default twice that) bounds
  them: a thread past it fails to start (`'error'` ERR_WORKER_INIT_FAILED, then `'exit'` 1).

## Known differences from node

`$HOME` (/root) and `/tmp` are writable when the image declares host shares (`node-fast`: `webpod-home`,
`webpod-tmp`, packages/fs-worker/README.md "Host shares"): the SDK mounts them in the guest and in every host
process, so both sides see the same files there (npm's cache in `~/.npm`, yarn's in `/tmp`). Otherwise they are
the read-only tree's, and tools that write there need another directory (`npm_config_cache`). Unix sockets
(`net.createServer().listen(path)`) connect host processes with each other wherever the path is, not with the
guest's (a guest's socket file is ECONNREFUSED to a host process, and the other way round).

`v8.serialize` (`src/impl-serdes.js`) writes V8's bytes except where JS cannot see V8's representation: an array of
doubles has its integral elements as Int32 (V8: all as doubles when its elements are packed doubles), an array is dense
when it has no holes (V8: when its elements are packed), a string is one-byte when its chars fit. Either reads the
other's. IPC cannot send handles (`send(message, socket)`).

Besides those of e4-integration.md §3.3: on JSC (Safari) an uncaught error is printed with its stack turned into
V8's shape (`Name: message` and `at` frames); errors printed by `console.log(err)` keep JSC's own stack.

When a host process ends, its child processes end with it, but for detached ones (`detached: true`): the controller
adopts those, as init would (ppid 1), and reaps them when they end.

require(esm): a module the realm has linked but not started evaluating (an `import` graph still on its way) is
evaluated by node when something require()s it; here require() loads another instance of it. A module of a
require()d graph seen from the realm's modules updates their bindings when it assigns one of its exported variables
(not when it changes one through `for (x of...)` or `for (x in...)`). A required module's own stack frames name its
file in V8 only (JSC and SpiderMonkey show evaluated code there, as for CommonJS modules).
