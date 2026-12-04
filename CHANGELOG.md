# Changelog

All packages, the engine and the built-in images share one version (`docs/release.md`). A
release's notes on GitHub are its section here (`scripts/release/changelog.mjs`); `git log` has
every commit.

## v0.2.7 (2026-12-04)

A fix release for host processes' renames and pipes. Two host processes that changed one directory at once (two npm
installs on one cache, a build's workers writing theirs) could have a rename look its source up in the destination's
directory: it failed with ENOENT or EBADF, or, the destination's directory having a file of the source's name,
reported success having renamed that file. A child that read its stdin synchronously could wait for good when its
stdin ended right after the last write, or get EOF before the last bytes. Only host-exec (`p9-vfs.js`, `pipe.js`) and
the SDK's `pipe.ts` change, as in 0.3.0; the sources of the engine, the FS Worker, the net Worker and the images are
0.2.6's. As every release, memory snapshots are bound to the engine's build (its id names the commit), so v0.2.6's do
not resume: such a pod boots cold and says why; disk snapshots restore as before.

### Fixed

- **Host processes: a read of stdin no longer waits for good after the end of its pipe**: a process
  that had read all of its stdin and looked for more just as its writer ended it slept on (the end does not change
  the word the wait looks at, and its wake-up came before the wait), now at most 100 ms: a child that reads its stdin
  synchronously (`fs.readSync(0)`, `node:wasi`), ended right after its last write (`child.stdin.end(data)`),
  sometimes never exited (26 such ends in 20000 in node).

- **Host processes: a pipe's last bytes before its end are no longer lost**: a host process
  reading its stdin, or a pipe at fd 3 and up from its parent, could get EOF with the writer's last bytes
  still unread, when they came in just as it looked (after its look at the data, before its look at the
  end). The e2e caught it once: a child at a socket on fd 3 got its parent's "a", then EOF, not "ab".

- **Host processes: a rename while other processes change the tree moves the file it names**: the 9P
  client looked the destination's directory up while it held the source's from its directory cache, and when another
  process had changed the tree meanwhile (any change: another npm install on the same cache) that lookup dropped the
  cache, the source directory's fid with it, which the walk to the destination's directory then took: the rename looked
  its source up in the destination's directory. It failed with ENOENT (npm's `EEXIST` for `rename
  …/_cacache/tmp/…`: cacache reports any failed rename so; two npm installs at once on one cache), or, the destination
  there already, "succeeded" without moving anything. A fid the cache lets go while a call holds it is now clunked once
  the call is done with it. An `open()` with `O_CREAT` and without `O_EXCL` (`appendFile`) that found the file another
  process made between its lookup and its create failed with EEXIST; it opens that file now, as open(2) does.

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**, as in 0.2.6: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread): `react-router build` exits 1 with an incomplete
  `build/client`. 0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.

## v0.2.6 (2026-12-03)

A fix release for memory. In Chromium, a page that had started about 900 host processes (a shell's
loop of git commands, a test runner's or npm scripts' many processes) had no room left for
ArrayBuffers and started no more: the FS Worker kept every ended process's rings. On WebKit the
engine's Workers grew with the guest's work, the garbage of its vCPU threads never collected (three
`npm ci` of an Angular app: 1.35 GB, now 0.56 GB; in Safari a guest `npm install`'s peak is about
1.8 GB lower). And a data disk of 2 GiB in memory failed (0.2.5's known issue). The engine (its
wasm), the FS Worker and `@webpodjs/abi` change. Every image's boot snapshot is bound to this
engine; as every release, memory snapshots are bound to the engine build, so v0.2.5's do not
resume.

### Fixed

- **Chromium: "Array buffer allocation failed" after about 900 host processes in a page**: each of a
  host process's sessions with the FS Worker (one a share: three in node-fast, the workspace, `$HOME` and `/tmp`) has
  two rings in 4 MiB, and the FS Worker's pump slept on them in an `Atomics.waitAsync` that nothing woke once the
  process ended: the pending wait kept the rings for as long as the FS Worker lived. Chromium has a fixed room for
  ArrayBuffers (its V8 sandbox, about 11 GB), and past about 2700 sessions every new one failed: host processes did not
  start, and later ones waited (a script's loop of a thousand commands, a test runner's or npm scripts' many
  processes). The FS Worker now settles a session's waits when it ends (`releaseWaits`, `@webpodjs/abi`): its test
  attaches and detaches 3000 sessions (it failed at 2726).

- **WebKit: the engine's memory no longer grows with the guest's work**: a vCPU thread's garbage was never
  collected (JavaScriptCore counts the engine's shared wasm memory in each engine thread's heap size, so its collections
  were gigabytes of allocation apart), and it made plenty: TB regions were built in JavaScript arrays, and TCI's calls of
  the Int128 helpers (every 128-bit guest access, SSE loads and stores) went through libffi's JavaScript. Three `npm ci`
  of an Angular app in one pod (install scripts included) left the engine's Workers at 1.35 GB, now 0.56 GB (WebKit; three runs each), as fast.
  `tb-regions.js` writes into buffers it reuses (the modules are the same bytes), and
  `patches/0010-tci-direct-i128.patch` calls those helpers directly.

- **A data disk of 2 GiB in memory**: the FS Worker panicked ("RuntimeError: unreachable") when a pod's
  data disk was in memory and 2 GiB, the Vite plugin's default `dataSize` and every image's boot snapshot's: a second
  tab of the pod (`onConflict: "ephemeral"`), `dataBackend: "memory"`. It was one allocation of the whole size, past
  wasm32's limit (2^31 − 1 bytes), and a smaller one was zeroed whole before the boot. Such a disk is sparse now: memory
  for what the guest writes, in chunks of 64 KiB (a second tab's FS Worker: 6 MiB at boot, 45 MiB after 32 MiB
  written); one that cannot get more memory fails the write (an I/O error in the guest), not the Worker.

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**, as in 0.2.5: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread): `react-router build` exits 1 with an incomplete
  `build/client`. 0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.

## v0.2.5 (2026-12-03)

A fix release for slow networks and for bytes from 0x80 in HTTP and in worker messages. A first
boot on a slow network failed while the engine downloaded (the host waited 60 s for its channels)
and booted cold while the boot snapshot did (one request with 30 s to answer), and a snapshot
download cut short started over; a boot now waits as long as its downloads make progress, and a
snapshot import goes on from what it stored. Host processes' HTTP parser read header values and
status lines with bytes from 0x80 to 0x9F as windows-1252 and passed a request target with a raw
byte from 0x80 to its handler, `v8.deserialize` changed such strings, a typed array over a
SharedArrayBuffer in a worker_threads message came as a copy (it still does on Firefox), and the
net Worker dropped header values with such bytes in `pod.fetch` and previews. The engine's
`engine-worker.js` (not its wasm), the FS Worker, the net Worker, the SDK and host-exec change. Every
image's boot snapshot is bound to this engine; as every release, memory snapshots are bound to the
engine build, so v0.2.4's do not resume.

### Fixed

- **A first boot on a slow network**: the engine's download (its wasm and guest package, 29 MB) counted
  in the 60 s the host waits for the engine's channels: at 0.45 MB/s a first boot failed with `ENGINE_UNAVAILABLE:
  engine did not report its channels`, and so did the next one, the download cut short having left nothing in the
  HTTP cache. The engine Worker downloads both itself now (the wasm compiled as it streams in) and reports their
  progress; the deadline counts from the end of the download, which fails only when it makes no progress for
  `engine.downloadStallMs` (default 30 s), saying how far it got: `downloading the engine (12.3 / 28.8 MB) made no
  progress for 30 s`. A download that fails says which asset and why (`engine wasm <url>: HTTP 503`). With this
  release's engine (`engine-worker.js`); with an older one the deadline counts from the boot, as before.

- **A boot snapshot on a slow network**: its import was one FS Worker request with 30 s to answer; the
  node image's (27 MB) takes 60 s at 0.45 MB/s, so the pod booted cold after 30 s, and the next visit downloaded it
  all again (or booted cold for good, the cold boot having written the data disk). The import fails now only when the
  FS Worker's downloads make no progress for `engine.downloadStallMs`, saying how much came (`fetch-boot-snapshot:
  its download made no progress for 30 s (12.3 MB downloaded)`), and one that has taken 5 s stores the RAM it
  downloaded as it arrives (in ranges of 1 MiB, the next one asked for as each comes in): an import cut short leaves
  it to the next one, which downloads only the rest. A cold boot's image reads counted in the 120 s the host waits for
  the agent's hello (`engine.bootTimeoutMs`); it waits on past them while the FS Worker downloads. The FS Worker
  reports its downloads as `{ type: "download", bytes }`.

- **Host processes: HTTP header values and status lines with bytes from 0x80 to 0x9F**:
  host mode's HTTP parser read the request and status lines and header values as windows-1252 (TextDecoder's
  "latin1"), not one char per byte as node does: a header value, a reason phrase or a Content-Disposition
  `filename=` with UTF-8 as it is ("€" e2 82 ac, "—" e2 80 94) came out as other chars and did not come back through
  `Buffer.from(v, 'latin1')`. Each byte is one char now, as in node.

- **Host processes: a request target with a raw byte from 0x80, a tab or a form feed gets 400, as from node**: node 22's HTTP parser (llhttp 9), and so the guest's node, refuses such a request
  (`clientError` with `HPE_INVALID_URL`; 400 Bad Request without a listener), with `insecureHTTPParser` too; a host
  process's server passed it to its handler, its URL garbled. It answers as node's now. Browsers, `fetch()`, undici
  and the usual clients percent-encode a URL and see no change; a client that sends raw UTF-8 in a path (an unencoded
  URL in curl, `http.request` with a latin1 path) gets the 400 any node 22 server gives it: percent-encode it
  (`encodeURI`).

- **Host processes: `v8.deserialize` gives strings back as they were**: a one-byte
  string's bytes from 0x80 to 0x9F came back as other chars (windows-1252: "\x80\x85\x9f" as "€…Ÿ") and a lone
  surrogate as U+FFFD, in every `v8.deserialize` of host processes: worker_threads messages, child_process's
  advanced serialization, `v8.deserialize` itself. They are the bytes' and code units' chars now, as V8's.

- **Host processes: a typed array over a SharedArrayBuffer in a worker_threads message is shared**:
  such a view (an `Int32Array` for `Atomics`, a `DataView`) came to the other thread as a copy of plain memory, so
  what one thread stored the other never saw. It shares the memory now, as node's, but on Firefox, where it is still
  a copy (Firefox delivers a SharedArrayBuffer over a MessagePort between Workers only sometimes).

- **`pod.fetch` and previews: header values and reason phrases with a byte from 0x80**: the net Worker
  decoded a guest server's header values as UTF-8, so one with a byte from 0x80 (a `Content-Disposition`'s
  `filename="..."` in UTF-8 as it is, a latin1 value) was no ByteString: `pod.fetch` and the preview worker dropped
  it without a word, and a reason phrase with one came as an empty `statusText`; a page's header value went to the
  guest as its chars' UTF-8, and so did the guest's HTTP clients' through `fetch()`. Values and reason phrases cross
  as ByteStrings now, one char per byte, as a browser's `fetch()` has them; a Chromium preview gets what Chromium's
  service worker makes of them.

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**, as in 0.2.4: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread): `react-router build` exits 1 with an incomplete
  `build/client`. 0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.
- **A data disk of 2 GiB in memory fails**: with `dataBackend: "memory"`, or in a second tab
  with `onConflict: "ephemeral"`, a 2 GiB data disk (the Vite plugin's default size) is one
  allocation past wasm32's limit, and the FS Worker fails at its start. The default
  `onConflict: "fail"` is not affected; a smaller `dataSize` avoids it; 0.3.0 has the fix.

## v0.2.4 (2026-12-03)

A fix release for six bugs 0.2.3 has: the engine's wasm JIT computed x86's one-operand 32-bit
`MUL` / `IMUL` wrong, and with it V8's optimized divisions by constants (Pyodide in the guest's
node failed); a 1 GiB pod had all its guest RAM resident from the boot on (Safari's WebContent
process peaks about 1.1 GB lower now); a host `npm ci` while a guest process watches the project
could still fail behind a backlog of the guest's replays (0.2.3's known issue); a gzip response
through the browser's fetch was cut at its compressed length (pip); `hostExec` in a tab that does
not hold the pod's workspace ran node in the guest; and a full disk hung the pod. The engine (its
wasm, and the agent in its initramfs), the FS Worker, the net Worker and the SDK change; host-exec
is 0.2.3's. Every image's boot snapshot is bound to this engine; as every release, memory snapshots
are bound to the engine build, so v0.2.3's do not resume.

### Fixed

- **The guest's hot code multiplied wrong, and divisions by constants with it**: the engine's wasm
  JIT computed x86's one-operand `MUL` / `IMUL r32` (EDX:EAX = EAX * r/m32) from whole 64-bit registers, whose high
  halves are not the operands': EDX came out as a signed product's high half for an unsigned multiply, an unsigned
  one's for a negative signed one. Only code run often enough to be compiled to wasm was wrong, and V8's optimized
  code (JS and wasm) divides by constants that way (`(x / 7) | 0`, `i32.div_s` by a constant): Pyodide in the guest's
  node failed after about two minutes ("memory access out of bounds", or an `OverflowError` in zipimport), and any
  guest program could compute such a division wrong without a sign. Native QEMU 8.2 and the engine's interpreter
  had it right. Pyodide in the guest now prints what a real CPU does (in five to seven minutes). Earlier engines
  have the same bug.

- **A 1 GiB pod had all its guest RAM resident from the boot on**: the engine takes a pod's
  RAM and its TCG buffer from above its wasm memory's break, zero memory of which only the pages the guest touches
  count, but only up to 1 GiB with the alignment; a 1 GiB pod (node-fast's boot snapshot, the Vite plugin's cold boots)
  went through emscripten's anonymous `mmap`, which memsets it whole. Its page held about 925 MB more from the first
  second: node-fast resumed from its snapshot, the engine's memory has 269 MB resident instead of 1 195 and the page
  process 0.85 GB instead of 1.77 in Chromium (WebKit 1.07 instead of 1.98, Firefox 0.77 instead of 1.69). A boot is up
  to 1 s shorter (the memset). Any size comes from the break now.

- **Host processes: `npm ci` while a guest process watches the project, behind a backlog of its replays**: with the guest still replaying the removal of a big `node_modules` for a watcher there (@parcel/watcher
  in the guest, one started with `WEBPOD_NODE=guest`), a host `npm ci` could still fail with `ENOTEMPTY` (v0.2.3's
  known issue), or exit 0 with `node_modules` a file short: a host process writing a path again whose delete the guest
  was replaying wrote into the replay's file, which the agent then removed. A host request that reaches a path by name
  now waits for the guest's batch on its way and for the replay of the path's delete; a removal that fails with
  `ENOTEMPTY` because of one of the directory's entries, or a create with `EEXIST`, goes again after it; a host
  change's replay stays known as one while the guest goes on replaying those before it (it was given up after 60 s);
  and the agent leaves the replay's file once another process opened it to write or wrote to it (its part comes with
  this release's engine). Such an `npm ci` (Angular 22's 254 packages, Chromium) also takes 26–38 s instead of
  43–61 s, about as long as without the watcher: the FS Worker no longer looks through all the replays it expects at
  every change.

- **A gzip response cut at its compressed length**: a host process's or the guest's HTTP(S) through the
  browser's fetch got a body the browser had decoded, framed by the target's `Content-Length`, the coded body's,
  when the target did not expose `Content-Encoding` to the page (only safelisted headers are readable; PyPI's JSON
  API: 9,567 of 40,256 bytes, so pip failed). Such a response's `Content-Length` is dropped now and its body sent
  chunked, as for one whose coding the page sees; only a visible `identity` keeps it.

- **hostExec in a tab that does not hold the pod's workspace runs node in the guest**: of a
  pod in several tabs (`shareTabs`), only the tab that holds the workspace serves host sessions. In
  another one `pod.hostExec.status` said "on" and each node spawn first booted a host Worker the FS
  Worker refused, then ran in the guest (exit 127 with "webpod: ENOENT" where the guest has no node).
  There it is now "unavailable" with the reason, node runs in the guest at once, and once that tab takes
  the workspace over (the other one closed) it turns "on" for the processes started from then on.

- **A full disk no longer hangs the pod**: where the browser's
  storage is full, OPFS refuses a new directory or file with NotFoundError (Chromium), which the FS
  Worker took for "not there" and then stopped on (`RuntimeError: unreachable`): it answered nothing
  more, and the pod hung at the next chunk of the root image it downloaded. That chunk is now served
  without being cached, as when the origin's quota is used up, and what has to be kept fails as it
  should: a data disk write with EIO, a workspace file or a snapshot with ENOSPC (EIO when the
  origin's estimate does not say it is full).

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**, as in 0.2.3: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread): `react-router build` exits 1 with an incomplete
  `build/client`. 0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.

## v0.2.3 (2026-12-02)

A fix release for four bugs 0.2.0 has: with a process in the guest watching the project, a host
`npm ci` could fail (ENOTEMPTY, or exit 70 when its file system session failed); in Safari private
windows the snapshot store stopped working after the first boot snapshot's import; and a host
process's stat cache could keep a file another process made missing, or one through a symlink
stale. The FS Worker (its wasm too) and host-exec change. The engine is v0.2.2's, file for file,
but its manifest's build commit, and every image's boot snapshot is bound to this engine; as every
release, memory snapshots are bound to the engine build, so v0.2.2's do not resume.

### Fixed

- **Host processes: `npm ci` while a guest process watches the project**: for its
  watchers the guest replays a host process's deletes, each by making the deleted path again for a
  moment. The removal of their directory (`npm ci` replacing `node_modules`) could then fail with
  `ENOTEMPTY`, and a failed request whose file a later one of the same batch had closed ended the
  process's file system session (exit 70, "its file system session failed"). A directory's removal
  now waits for the replays under it, and a request that fails with `ENOTEMPTY` that way goes again
  after the replay, as one that met a replayed path with `ENOENT` already did.

- **The snapshot store after a boot in a Safari private window**: where the snapshot
  store is in IndexedDB (Safari private windows, WebKit temporary profiles: no OPFS sync handles),
  everything a FS Worker did with it after a boot snapshot's import failed with "The database
  connection is closing": a second import (another boot of the image), storing the downloaded RAM
  after the resume (a warning; the next boot downloaded it again), memory snapshots. Since v0.2.0 the import reads the RAM back on another handle of the store, and that handle closed the
  connection they share when it went. The connection is closed when its last handle goes now.

- **Host processes: a file another process made, or one seen through a symlink, could stay missing**: a host process's stat cache answered from what it had looked up
  before. A file a lookup had found missing stayed `ENOENT` for `open()`, `readFile` and streams
  after another process (a child) made it, until the process changed something itself
  (create-expo-app: "Something went wrong in downloading and extracting the project files:
  ENOENT"); and a path through a symlink kept what it stat'ed as (missing, its size) after the
  process made, wrote or removed the file under its directory's own name:
  `fs.existsSync('link/f')` stayed false after `fs.writeFileSync('dir/f')`, a read of `link/f`
  failed with `ENOENT` (pnpm's `node_modules` are links). Both follow those changes now.

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**, as in 0.2.2: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread): `react-router build` exits 1 with an incomplete
  `build/client`. 0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.
- **A host `npm ci` can still fail while a guest process watches the project**: with a large
  backlog of the guest's replays (the removal of a big `node_modules` replayed for a watcher there,
  one started with `WEBPOD_NODE=guest`, @parcel/watcher in the guest), one host `npm ci` in several
  can fail with ENOTEMPTY (5 of 6 passed; 0.2.2: 1 of 6). Stopping the watcher for the install avoids
  it.

## v0.2.2 (2026-12-02)

A fix release for one bug of host processes: a host process that writes thousands of files at once
(`npm ci` replacing a large `node_modules`) could end the guest agent's session, which killed the
guest processes it ran (the shell running the command: killed by a signal), and the pod then ran no
command again. Only the SDK changed. The engine is v0.2.1's, file for file, but its manifest's
build commit, and every image's boot snapshot is bound to this engine; as every release, memory
snapshots are bound to the engine build, so v0.2.1's do not resume.

### Fixed

- **A host process writing thousands of files no longer ends the guest agent's session**:
  the workspace's changes go to the guest's replay in batches, and the one of `npm ci` replacing a
  large `node_modules` (16k paths, 1.6 MB) was above the agent's frame limit: the agent ended its
  session and killed the guest processes it had started (the shell running the command: killed by
  a signal), and the pod ran no command again, usually at a pod's second or third `npm ci` of such
  a project. The SDK sends a batch in parts within a frame now, and no message above one.

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**, as in 0.2.1: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread): `react-router build` exits 1 with an incomplete
  `build/client`. 0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.
- **A host `npm ci` can fail while a guest process watches the project**: while
  the guest replays the removal of a large `node_modules` for a watcher there (one started with
  `WEBPOD_NODE=guest`, @parcel/watcher in the guest), the host process's `rmdir` can get ENOTEMPTY,
  or the process exits 70 ("its file system session failed"). Stopping the watcher for the install
  avoids it. Not new: 0.2.1 ended the agent's session at the first such batch instead.

## v0.2.1 (2026-12-02)

A fix release for host processes and the `node` images. In the guest, `next build` and `next dev`
no longer exit with code 9: the node wrapper's V8 flags stay out of `process.execArgv`, which tools
pass on in their children's `NODE_OPTIONS`. Several fast-mode fixes come with it:

- dev servers that restart by killing their old process (nodemon, `nest start --watch`) get their
  port back at once;
- `server.close()` of an http server ends at once instead of after the keep-alive timeout (a
  test's `afterAll(() => server.close())`);
- a copy from `/tmp` into the project works (create-react-router);
- vite 8.0 to 8.3 builds run in the guest instead of failing;
- a thread's ports close with it (Angular 21's `ng build` exits);
- an awaited WebAssembly compilation keeps its process alive (Angular 22 and vitepress exited 0
  without building), and in Safari it no longer waits for ever;
- paths with `//`, `.` or a `..` that leaves a mount name what they name on Linux
  (`react-router dev` in Safari and Firefox);
- an uncaught error ends a process as in node.

The engine is v0.2.0's, file for file, but its manifest's build commit (wasm `f697c3cf…`, the same
kernel and initramfs). The `node` and `node-fast` images are rebuilt with the new wrapper, and
every image's boot snapshot is bound to this engine; as every release, memory snapshots are bound
to the engine build, so v0.2.0's do not resume.

### Fixed

- **A killed host process's ports are free at once**: a dev server that
  restarts by killing its old process and starting a new one at its exit (`nest start --watch`,
  nodemon) got EADDRINUSE in fast mode, as the net Worker kept a killed process's listens until
  its last data came (its `bye`, which a killed process never sends) or a second. A process's
  listens now end with its host socket, as an exit closes a listening socket; the connections it
  accepted still get that second.
- **Each mount of a host process has an `st_dev` of its own**: `/workspace`,
  `/root` and `/tmp` all had one, while each numbers its inodes from 1, so a directory of `/tmp`
  could have the device and inode of one of the project's. `fs.cp` from `/tmp` into the project
  then failed with `ERR_FS_CP_EINVAL` (create-react-router, which unpacks its template in `/tmp`,
  exited 1), and tools that tell files apart by device and inode (tar, chokidar, webpack) could
  take one for another.
- **vite 8.0 to 8.3 in fast mode**: rolldown's wasm build before 1.3.4 (vite 8.0 to 8.3,
  and lockfiles of vite 8.4 from before 1.3.4) has a loader host mode does not run (it needs
  `@napi-rs/wasm-runtime`, which is not fetched with it), and `vite build` and `vite dev` failed with
  "Cannot find native binding". Such a process now runs in the guest, as one with a native addon
  does: vite 8.3's build of a small app takes about a minute there. To run vite on the host, update
  to vite 8.4 with rolldown 1.3.4 or later (`npm update rolldown` for a vite 8.4 lockfile); 0.3.0
  runs the older ones on the host too.
- **A thread's MessagePorts close as it ends**: the ports a host process
  gives a `worker_threads` thread (in `workerData`'s `transferList` or a message to it) now close
  as the thread ends, as in node: their peers get `close` and no longer keep the process alive
  once its work is done (`@angular/build` 21 compiles TypeScript in a piscina thread given such
  ports). And an asynchronous WebAssembly compilation holds the process until it settles, as in
  node: a process that only awaited one exited before it was done (`@angular/build` 22 awaits
  xxhash-wasm's before it builds). On WebKit `WebAssembly.compile` and `instantiate` run the
  synchronous constructors (in a microtask): an asynchronous instantiation could wait there for
  ever once a napi-rs substitute's threads were waiting (vite 8's es-module-lexer under rolldown's).
- **next build and next dev in the guest**: the `node` image's node wrapper, which
  is node-fast's guest node too, put V8's tier flags (`--no-maglev`,...; 0.1.3) in
  `process.execArgv`, and tools pass execArgv on in their children's `NODE_OPTIONS`, where node
  refuses V8 flags: next's build workers and dev server exited with code 9 (`--no-maglev is not
  allowed in NODE_OPTIONS`) in the guest, and in node-fast's fast mode, whose fallback table sends
  next there. The flags stay on node's command line, and a preload
  (`/usr/libexec/webpod/node-flags.cjs`) takes them out of `process.execArgv`, which keeps the
  preload: a child of `process.execPath` that preloads it (`fork()`, or such a `NODE_OPTIONS`)
  gets the flags from it. `WEBPOD_NODE_FLAGS` works as before. node-fast's fallback table also
  sends the node workers that a guest next's turbopack starts from `.next` to the guest
  (`**/.next/**`): on the host they loaded tailwind's native `@tailwindcss/oxide`, which 0.2's host
  processes have no wasm build of (`next build`: "Cannot find native binding").
- **`react-router dev` in Safari and Firefox**: a host process did not find
  a path with repeated slashes or `.` components (`//workspace/app`, `/workspace/./app`), as it
  chose the mount by the path as written, nor one whose `..` leaves a mount (`/workspace/../tmp/x`,
  which it looked up at `/`). react-router 7's vite plugin imports `file:///` and an
  absolute path, that is `file:////workspace/...`, whose path is `//workspace/...` in Safari and
  Firefox (Chromium's URL drops the extra slash), and `react-router dev` failed with
  ERR_MODULE_NOT_FOUND. Such paths now name what they name on Linux, for `fs` too.
- **`server.close()` of a host process's http server ends at once**: its
  list of connections was always empty, so `server.close()`, `closeIdleConnections()` and
  `closeAllConnections()` closed none of its keep-alive connections, and close waited for them to
  time out (`keepAliveTimeout`: 72 s with fastify 5, about 5 s with express, koa, hono and h3), as
  did the tests that close their server in `afterAll` (jest, vitest). It holds the server's
  connections as node's does now, and `headersTimeout` and `requestTimeout` apply as in node.
- **Uncaught errors in host processes**: an uncaught exception or an unhandled
  rejection ran the process's `exit` listeners twice. And on Firefox an unhandled rejection whose
  reason is an Error printed as "UnhandledPromiseRejection: This error originated..." without its
  stack and properties (node tells an error by its own `stack`, which SpiderMonkey's errors do not
  have), and one host mode cannot run (a native addon required in an async function: argon2,
  bcrypt) exited 1 instead of running the process in the guest.

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread), in Chromium, Firefox and Safari: `react-router build` exits
  1 with an incomplete `build/client` (0.2.0's exited 0, its CSS without the utility classes).
  0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.

## v0.2.0 (2026-12-02)

Host processes: `node`, `npm` and `npx` can run in the browser's own JavaScript engine instead of
in the pod's emulated Linux (`hostExec`, experimental). A 154-package `npm install` takes 3 to 8 s
(Firefox: about 20 s) instead of 2 to 10 minutes, and `vite dev` answers in 2 s and updates in 40
to 150 ms, in Chromium, Safari and Firefox; host processes use the pod's files, network and ports,
and every other program still runs in the guest (`docs/host-exec.md`). The new `node-fast` image
runs a `node` started in the guest on the host too. A pod with host processes runs in an execution
origin, a cross-origin frame on a site of its own (`webpodexec.top` by default), and previews now
default to the SDK's own preview origins. Boots start sooner: a first boot imports the boot
snapshot while the engine starts, and a second pod of an image downloads no boot snapshot again
(the pods of an origin share their snapshot chunks). The engine is rebuilt with two fixes to
emscripten's threads (WebKit's garbage collections, a race at boot); as every release, memory
snapshots are bound to the engine build, so v0.1.4's do not resume.

### Added

- **Execution origin**: `Pod.boot({ executionOrigin })` runs the pod (engine,
  FS and net Workers, agent) in a hidden cross-origin, cross-origin isolated iframe on a site of
  its own (the SDK's `exec-frame.html`); the app's `Pod` keeps its API and talks to it over one
  MessagePort. What runs there cannot read the app's OPFS, IndexedDB, Cache Storage, cookies or
  DOM, sends no request to the app (the guest is denied the app's origin), and the app's page
  compiles no wasm. Optional: without it nothing changes. `engine.fs` / `engine.net` are passed
  as data there (`{ url, init, options }` / `{ url, options }`). The vite plugin's
  `executionOrigin` serves it in development and writes `dist-exec/`. Pods' storage is then
  partitioned by the embedding site, and WebKit gives the frame a tenth of the quota
  (`docs/deploy.md`, "Execution origin").

- **Host processes** (experimental;: meadow, cinder, flint, finch, amber, teal, fennel,
  cobalt, aspen, sparrow, otter, garnet): `Pod.boot({ hostExec: { node: true } })` runs the `node`,
  `npm` and `npx` of `pod.spawn` and `pod.exec` in Workers next to the pod (in its execution origin
  by default), on Node's own library (v22.23.5, the image's node) and webpod's bindings
  (`@webpodjs/host-exec`): a 154-package `npm install` takes 3 to 8 s (Firefox: about 20 s) instead
  of 2 to 10 minutes. Host processes see `/workspace` live through the FS Worker, connect through
  the net Worker (its routes, deny rules and relay), listen in the guest's port space (previews,
  `pod.fetch` and the guest's `localhost` reach them), and start node children, `fork()` children
  with IPC, `worker_threads` threads and unix sockets as host processes too; esbuild, rollup,
  rolldown and lightningcss run as their wasm builds, and any other program runs in the guest with
  its stdio, exit code and signals. A process that meets something host mode cannot do runs again in
  the guest when nothing visible happened yet, else exits with code 70 (`pod.hostExec`'s `fallback`
  event); `pod.hostExec` has its `status` and an `enabled` switch. Release assets
  `webpodjs-host-exec-<version>.tgz` and `webpod-npm-tree-<version>.bin` (`docs/host-exec.md`:
  options, differences from node, known gaps, numbers).

- **The `node-fast` image**: the `node` image with host mode.
  With `hostExec`, a `node` started in the guest (a terminal, an npm script, a `#!/usr/bin/env
  node` bin) runs on the host through the image's node shim, with its terminal, stdin, signals and
  exit code; `$HOME` and `/tmp` are host shares that both sides see (`webpod-home` in OPFS,
  `webpod-tmp` in memory, at most 512 MiB); fallback tables (the image's, the project's
  `.webpod/host-exec.json`, the SDK's) send programs by name to the guest's node. Without
  `hostExec` it behaves as `node`.

- **A default execution origin for host processes**: with
  `hostExec.node` and no `executionOrigin`, the pod runs in `Pod.defaultExecutionOrigin`,
  `https://webpodexec.top/webpod/v<version>/sdk/exec-frame.html`, which serves this version's
  engine, Workers, host-exec with npm's tree and the built-in images. Host processes' Workers may
  send no request themselves (`connect-src 'none'`). `executionOrigin: false` runs them in the
  app's page, with its privileges: only for code you trust.

- **The vite plugin's `hostExec`**: serves host-exec's Worker and npm's tree in the
  app and in the execution origin (`dist-exec/`); `bootPod` shares the whole workspace with host
  processes and gives the FS Worker the image's host shares.

- **Host mode in the agent protocol**: `HostSpawn` for the node
  shim, `HostListen` / `HostUnlisten` to hold a host process's port in the guest,
  `HostOutputClosed` (`docs/agent-protocol.md`, "Host mode").

- **mini-ide's fast mode**: `node-fast`, `hostExec` and the execution origin by
  default; `?mode=guest` boots the regular way.

### Changed

- **A first boot from a boot snapshot starts sooner**: the engine starts (QEMU up to
  its channels) while the FS Worker imports the image's boot snapshot and restores the data disk
  from it, and attaches its devices once that is done; the FS Worker starts while `boot.json` loads,
  and opens the volumes with the image manifest's fetch, the OPFS probe and the pod lock at once. A
  first visit from node-fast's boot snapshot reaches the agent about 0.45 s sooner in Playwright's
  Chromium (median 4.47 s before, 4.03 s after) and 0.5 s in its WebKit (5.55 s, 5.03 s). WebKit's
  one-time OPFS cost on a page's first pod (0.3–0.55 s on the iOS simulators, about a second in
  Playwright's WebKit, whatever the origin's OPFS holds) stays: with `engine.fs` as a factory the
  engine starts meanwhile (`docs/deploy.md`, "Storage").

- **Pods of an origin share their snapshot chunks**: with OPFS, the chunks of
  snapshots (data disk, workspace, RAM, device state) go to one store per origin,
  `webpod-snapshot-chunks`, instead of each pod's `webpod-snapshots/<pod>/chunks`. Another pod of
  an image resumes from its boot snapshot without downloading it again: node image, 0.4 MB fetched
  instead of 27.4 MB and 40 MB more storage instead of 81 MB; with 40 ms and 100 Mbit/s per request
  its boot takes 1.8 s instead of 4.5-4.9 s in Playwright's Chromium, 2.4 s instead of 3.2 s in its
  WebKit. A sweep under the Web Lock `webpod:snapshot-chunks` deletes the chunks no pod's snapshot
  refers to: after `delete-snapshot`, a minute after the FS Worker starts when the pod is quiet, and
  on `sweep-snapshot-chunks`. Existing pods' chunks stay readable and move with their next
  snapshot.

- **WebKit counts new files at their size**: WebKit counts every OPFS file written
  through a sync access handle as at least 1 MiB of quota for as long as the page lives. Where
  it has `createWritable` (Safari 27, iOS 26; not iOS 18), the FS Worker now writes new files with
  it: workspace files past 16 KiB once closed (or fsynced), image cache chunks and snapshot blobs.
  In Playwright's WebKit, a host-mode `npm ci` of 154 packages after booting node-fast counts
  190 MB instead of 880 MB, the boot 22.6 MB instead of 47 MB, and a cross-origin frame's 100 MB
  takes 383 small files instead of 23 before `ENOSPC`. Other browsers are unchanged.

- **Previews default to the SDK's own preview origins**: `pod.net.expose` (and
  `<PodPreview>`, the vite plugin's `preview`) without `relay` show each preview on an origin of
  its own, `https://{id}.webpodsandbox.top/v<version>/preview-relay.html`
  (`Pod.defaultPreviewRelay`, `DEFAULT_PREVIEW_RELAY`), where the guest's pages reach neither the
  app nor other previews. Before, they ran on the app's origin, as the app. `relay: false` (or
  `Pod.defaultPreviewRelay = false`, the plugin's `previewOrigin: false`) keeps previews on the
  app's origin; unreleased builds (`VERSION` 0.0.0) default to it.

- **The engine needs no `'unsafe-eval'` in the CSP**: the engine Worker ran the
  emscripten file packager output (`webpod-guest-load.js`) with `new Function`, so sites and apps
  had to allow `'unsafe-eval'` for `/engine/`. The engine dist now also has it as an ES module,
  `webpod-guest-load.mjs` (`engine-manifest.json` key `dataLoaderModule`), which the Worker
  imports; `'wasm-unsafe-eval'` is enough. The new `engine-worker.js` needs that key: an engine
  dist built before is refused with an error naming the fix, `engines/qemu-wasm/guest-load-module.sh
  <dist>` (`build.sh` runs it; no engine rebuild).

- **WebKit: the engine's idle threads let garbage collections end**: JavaScriptCore
  keeps a thread's heap access while it waits in `memory.atomic.wait` or `Atomics.wait`, so a
  collection of its heap cannot end, and the page's GC helper threads (one fewer than the cores)
  wait with it. Engine threads idle in a futex in the middle of one held them all, and a host
  process that then waited for a collection of its own (a new `WebAssembly.Memory`, a Worker
  exiting) never got it: in Playwright's WebKit, `vite dev` in host mode never listened in 34 of
  73 runs, three at once. A futex wait of the engine that times out (at least every 100 ms) now
  lets the thread end its collection (`engines/qemu-wasm/emsdk-futex-gc.patch`, an engine
  rebuild), and host processes' blocking waits go in slices of 100 ms: 0 of 24, and 20 runs of 20
  in a row. Chromium and Firefox are unchanged; reproduces it
  without webpod.

### Fixed

- **A snapshot taken after its base was deleted**: the data disk's next snapshot
  after a restore reused the chunks of the restored snapshot that were not written since; when that
  snapshot had been deleted (its chunks freed), restoring the new one failed. Those chunks are
  read again now.
- **The vite plugin's 304s had no COOP / COEP**: Vite adds `server.headers` to its
  200s only, so a file it revalidated (a `public/` file, a module) came back as a 304 without the
  isolation headers, and in a page a service worker controls (the plugin's preview service worker,
  or the app's own) WebKit refused a Worker started from it again ("Worker load was blocked by
  Cross-Origin-Embedder-Policy"; pnpm's threads in host mode). The plugin's dev and preview
  servers set them on every response.
- **The engine could stop at boot with "Out of bounds memory access"**: a race in emscripten
  3.1.50's synchronous proxied calls (the caller's context freed before the call was signalled done)
  made WebKit's engine stop now and then under a full CPU (twice in 0.2.0-rc.0's e2e; the race is in
  every engine so far); signalled before the unlock now, as emscripten does since PR (an
  engine rebuild, `engines/qemu-wasm/emsdk-proxy-finish.patch`).

### Known issues

- **Host processes: what runs in the guest's node instead** (`docs/host-exec.md`, "Known gaps"):
  node-fast's fallback table sends `next` (`AsyncLocalStorage` does not follow `await`), native
  builds (`**/node-gyp/**`), `oxlint` (no wasm build of its binding) and jest (`jest`,
  `jest-worker`: its test files run in `vm` contexts) to the guest; `AsyncLocalStorage` across
  `await` and ES module graphs with an import cycle fall back to it too. Host processes have no `vm`
  contexts before 0.3.0, and a tool that catches the error does not fall back: vitest's `jsdom`
  environment fails on the host (its `happy-dom` one works), so use `happy-dom`; listing `vitest` in
  the project's `.webpod/host-exec.json` runs it in the guest, where a `jsdom` worker can take
  longer to start than vitest's 60 s (`Timeout waiting for worker to respond`). Host processes and
  the guest's processes cannot connect to each other's unix sockets.
- **Host processes: sass-embedded runs its compiler in the guest**: its compiler is a native
  program (Dart Sass on the Dart VM), which a host process starts in the guest, so sass-embedded
  works more slowly than `sass` (Playwright's Chromium: a vite build with one SCSS file takes
  7.7 s, 3.7 s with `sass`; each start of the compiler, as a `compileString` does, about 4.5 s).
  0.3.0 loads `sass` in place of `sass-embedded` on the host.
- **Host processes in Safari and Firefox: V8's stack trace API is emulated**:
  `Error.prepareStackTrace` gets CallSites and `Error.captureStackTrace` works there too (depd,
  callsites, source-map-support; pnpm), but the CallSites know no receiver (`getTypeName()` is
  null), and in Safari the frames of code under `node_modules` and of node's library have no file
  or line (`docs/host-exec.md`, "Differences from node in the guest").
- **Playwright's WebKit: a cross-site frame holds about 100 MB**: WebKit gives the execution
  origin a tenth of the quota, so in Playwright's WebKit a large `npm ci` there ends with `ENOSPC`,
  and a host process started after it may hang. Safari and iOS give the frame gigabytes.

## v0.1.4 (2026-12-01)

A fix release for the FS Worker. A pod that writes many small files into a full origin (npm in a
pod that runs in WebKit's cross-site frame, whose quota is a tenth of the top origin's) no longer
leaves the guest's writes hanging and its processes unkillable: they fail with `ENOSPC` at once, and
`/workspace` goes on working. The FS Worker also logs where its start goes. The engine is v0.1.3's,
file for file (wasm `8e4cad01…`, the same kernel and initramfs) but its manifest's build commit, and
the images are rebuilt for it; as every release, memory snapshots are bound to the engine build, so
v0.1.3's do not resume.

### Fixed

- **A full origin no longer stalls the workspace**: writing many small files into a
  full origin (npm in a pod in WebKit's cross-origin frame, 100 MB in Playwright) left the guest's
  writes waiting for good, its processes unkillable. WebKit refuses a new sync access handle there
  with `InvalidStateError`, which the FS Worker retried for 7.6 s per file; its periodic syncs,
  each that long, queued up ahead of every request; and the bytes of files whose object could not
  be made were held without end. Now an OPFS failure in a full origin (by
  `navigator.storage.estimate()`) is `ENOSPC` at once, a create or write that finds no room gets
  it, syncs no longer pile up, and the workspace goes on working; a file that could not leave the
  inline store keeps its contents.

### Added

- **The FS Worker logs where its start goes**: one `info` line per init with the
  whole time, when its wasm was ready, the volumes by step (image manifest, OPFS probe, chunk cache,
  pod lock, data disk), the workspace, the snapshot store, and the `createSyncAccessHandle` calls Safari
  refused and were retried, with the time waited. It showed why 0.1.3's FS Worker started
  200–400 ms later than 0.1.2's on iOS: not the code, WebKit's one-time cost per page load for the
  OPFS files of the origin, 0.3–0.4 ms each.

## v0.1.3 (2026-12-01)

A performance release, above all for Safari and iOS. The engine's JIT settings apply now (since
v0.1.0 they never had), and on JavaScriptCore the modules the JIT evicts are collected: `npm
install` in a pod is 2.6x faster in Safari 27.2 (383-424 → 153 s), about 9% faster on iOS 26, and
long builds no longer run Safari's Web process out of memory. node in the node image runs V8 with
fewer tiers (`npm install` 0.80x the time, vite HMR 6.5 → 1.7 s), `/workspace` is faster for the
guest, and Safari's fresh-origin EIO errors on `/workspace` and the data disk are gone. The
front-end compatibility suite gives the same results as v0.1.2's, 1.3-1.5x faster. The engine
wasm is `8e4cad01…`; as every release, memory snapshots are bound to the engine build, so
v0.1.2's do not resume, and the images' boot snapshots are made for this one.

### Changed

- **node in the node image runs V8 with fewer tiers**: `node` is a wrapper
  that starts it with `--no-maglev --no-sparkplug --invocation-count-for-turbofan=30000
  --invocation-count-for-osr=8000`, so that the guest's JIT translates far less code. With this
  release's JIT threshold: `npm install` of vite + react 0.80x the time
  (543/577 → 433/460 s), vite HMR 6.4–6.6 → 1.7 s, CPU-bound code unchanged, `node -e 1` 0.1–0.3 s
  slower; every case of the front-end compatibility suite gives the same results with and without
  it. `WEBPOD_NODE_FLAGS` replaces the flags, set and empty turns them off
  (`images/README.md`).
- **`/workspace` is faster for the guest**: the FS Worker creates new
  files' OPFS objects in the background (their bytes held in memory meanwhile, up to 64 MiB, 32
  MiB on phones and tablets), keeps files up to 16 KiB inline in its metadata (was 4 KiB) and
  answers most 9P requests without a promise: 3.7 µs a message instead of 37. `npm install` of
  154 packages on `/workspace`: 6.40 → 4.78 s with an empty cache, 5.45 → 3.59 s with a
  warm one (Chromium); Safari 27.2 warm 1.7–2.8 → 1.3 s. Durability is unchanged: `fsync`,
  `pod.fs.sync()` and durable writes wait for the objects.

### Fixed

- **Previews keep loading their modules after the preview service worker restarts** (Firefox, also Chromium): a preview document's absolute-path requests (`/@vite/client`,
  `/src/main.jsx`) are routed by the document's client id, which the worker remembered from the
  navigation, or by their Referer. A worker that had stopped and started again (after 30 s idle,
  or, in Firefox, once a fetch event outlasted its extended timeout, such as a guest's first, slow
  vite response) had forgotten the client, and a module imported by another module has that
  module as its Referer: those requests went to the app's server (vite dev: 404 or its
  `index.html`), and a vite app in the preview never rendered (Firefox, after a long `npm
  install`). The worker now asks such a client for its URL, once per client and worker run; and
  pages that serve previews (and the preview origin's relay) send it an event every 10 s, so it
  keeps running.
- **The engine's JIT options apply**: the engine read
  `jitThreshold`, `jitMaxModules` and `tbRegions` when its runtime started, before the boot
  message set them, so a pod that `Pod.boot()` had prepared ahead (the default) always ran with
  the built-in values. They are now read when the machine is built: a TB is compiled after 4000
  runs instead of 1500 (npm and vite a few percent faster, otter's A/B), Firefox keeps at most
  5000 modules (with 15000 it ran out of memory) and WebKit 3000 (below). Memory snapshots taken
  before are unaffected (the settings are not bound).
- **Safari and iOS: long builds in a pod no longer run the Web process out of memory**. JavaScriptCore did not count the code of the wasm modules the JIT compiles
  toward its garbage collection, so the ones it evicts were not collected: about 0.7 MB each,
  until WebKit ended the Web process at its memory limit (Playwright WebKit on Linux: `npm install`
  killed at 8 GiB after about 10k modules). On JavaScriptCore each module now also allocates about
  1 MiB of short-lived memory that the collector does count, and the engine keeps at most 3000
  modules alive (1000 on iPhone and iPad; Firefox 5000). An iPad asking for desktop pages has a
  Mac's user agent in the engine's Worker: the SDK tells the engine (`constrained` in the boot
  message, `docs/host-engine.md`). Playwright WebKit, `npm install --offline express`: 177-191 s,
  peak 5.1-5.5 GB (was killed).
- **Safari: removing a file on `/workspace` no longer fails with EIO**: WebKit sometimes
  refuses to remove a file whose sync access handle was just closed; the removal is now retried
  in the background (an object still left is collected on the next open), and opens it refuses
  under load or on a fresh origin are retried, for up to about 8 s while a new file's bytes wait
  in memory (otter: Safari 27.2 and iOS 26, 33 npm rounds on fresh origins after the fix, 1
  failure, then none with the longer retries).
- **Safari: the data disk no longer fails with EIO on a fresh origin**: the data disk's
  OPFS files get the same retries when Safari refuses a sync access handle, and a discarded chunk
  WebKit refuses to remove is emptied instead.
- **A full origin is ENOSPC on `/workspace`, not EIO**: OPFS writes refused with
  `QuotaExceededError` (the origin's quota used up; WebKit gives a cross-origin frame a tenth of the
  top origin's) or that make no progress reach the guest as ENOSPC ("No space left on device") and
  `pod.fs` as `WebPodError` code `ENOSPC` (new), so `npm` and other tools report a full disk. The
  data disk is unchanged: virtio-blk has only one error status, which the guest reports as EIO.
- **A `/workspace` operation that fails to be recorded has no effect**: when
  the metadata log could not be written (a full origin, an I/O error), the change stayed in memory
  without being persisted, e.g. a file whose create failed with ENOSPC made the next create of the
  name fail with EEXIST. Every structural operation is now undone when its record fails, a
  shrinking truncate cuts the data only once recorded, and files whose sync fails are synced
  again later.

## v0.1.2 (2026-11-30)

A fix release: tools that need Wasm SIMD in the guest run (vite 8, vitest 5, today's
create-vite template), Ctrl-C stops commands in a terminal again, Safari and iOS no longer keep
memory for every `pod.fetch()`, and a first boot with `/workspace` is about 0.4 s faster. The guest
CPU model changed (x86-64-v2), so memory snapshots taken with v0.1.1 do not resume; the engine is
the build the release gate tested (wasm `b973e60f…`) and the images' boot snapshots are made for it.

### Fixed

- **Wasm SIMD in the guest: vite 8, vitest 5 and other tools that need it run.** The guest CPU
  was QEMU's `qemu64`, without SSSE3, SSE4.1, SSE4.2 and POPCNT, so node's V8 had no Wasm SIMD
  (`es-module-lexer`: "Wasm SIMD unsupported"). The engine now passes `-cpu
  qemu64,+ssse3,+sse4.1,+sse4.2,+popcnt` (x86-64-v2), and V8's code is faster with it too (about
  10 % on node workloads); the first `node` after a boot may take about 0.3-0.5 s longer (0.8 s
  after a cold boot). Memory snapshots record the model (binding key `cpu`): boot snapshots have to
  be made again with this engine.
- **Ctrl-C and `kill("SIGINT")` stop commands again** (since v0.1.0; poppy): every process
  the agent started ignored SIGINT and SIGQUIT, inherited from the background subshell the
  guest's init starts the agent in, so ^C in a terminal did not stop `sleep`, `tail -f`, shell
  loops or python scripts (node resets them itself: npm and vite stopped). The agent now gives
  every process it starts the default action. Needs the engine of this release (its initramfs
  has the agent).
- **A first boot with `/workspace` is about 0.4 s faster again**: the agent
  binds a shared folder's local paths itself (Mount with fstype `bind`, agents with
  `mount-bind`) instead of a busybox script whose commands are slow in a guest whose JIT is still
  cold (Chromium, cold boot: 430–490 ms → 65–85 ms for `node_modules`). Needs the engine of this
  release (its initramfs has the agent); older agents keep the script.
- **Safari and iOS: `pod.fetch()` no longer keeps memory**: WebKit never
  collected a `pod.fetch()` Response, its body stream or its MessagePort (about 10 KB a request
  on iOS 26), because the stream's callbacks could reach the Response through the promise that
  returned it and WebKit holds a Response's body stream from native code. The SDK now drops the
  promise's resolvers once used; the preview service worker had the same cycle for every preview
  request. Safari 27.2, 5 min of inbound soak: 0 of 11424 Responses left after a collection, the
  content process flat after the first minute (was +13 to 25 MB a minute); iOS 26 Simulator,
  14 min (about 50,000 requests): 285 to 324 MB (was +23 to 35 MB a minute); Linux WebKit: 2 of
  1272 (was all of them).

### Known issues

- **The engine's JIT options from the SDK have no effect** (since v0.1.0; lotus): `Pod.boot()`
  prepares the engine ahead, and the engine reads `jitThreshold`, `jitMaxModules` and `tbRegions`
  when its runtime starts, before the boot message sets them. Engines therefore run with their
  built-in values (a TB is compiled after 1500 runs, up to 15000 modules, 16 TBs per region), not
  the 4000 (and 5000 modules in Firefox) that v0.1.0's notes and the engine's README give; every
  published measurement was taken that way. In Firefox a heavy JIT workload can therefore run out
  of memory (tansy: "out of memory" after one round of a node workload with 15000 modules,
  none with 5000). A later release applies them.
- **Safari and iOS: long builds in the guest take a lot of memory** (as in v0.1.1; otter): WebKit's
  content process grows much faster with the engine's compiled code than other browsers'. Linux
  WebKit, `npm ci` in a 1 GiB node pod: 3.4 to 7.6 GB in 4.5 min, then the process ended (Chromium:
  1.6 to 3.4 GB, done in 392 s). On a real iPhone such a build may be ended by the system. WebKit
  gets no lower limit on compiled modules than the engine's 15000; one is being measured with.

## v0.1.1 (2026-11-30)

A fix release: long `npm install`s finish (the engine no longer recompiles code over and over),
iOS 26 networking no longer slows down, page writes are durable, `/workspace` changes reach the
guest reliably and are shared across tabs; previews can run on an origin of their own (optional).
The engine is the build the release gate tested (wasm `c3a42e20…`); the images' boot snapshots
are made for it.

### Fixed

- **iOS 26: pod networking no longer slows down in long sessions** (the v0.1.0 known issue
  "guest egress through `fetch()` gets slower"). Every idle wait of the net Worker, and of the FS
  Worker and the SDK's ring pumps, made a new `Atomics.waitAsync` with a 50 ms timeout; iOS 26's
  WebKit got slower with each one (a connection-churn soak went from 0.5 s to 4.8 s per round in
  15 min; a minimal page-to-Worker ping,, from 0.25 ms to 4 ms in 5 min).
  Rings now keep one waitAsync per word, without a timeout, and reuse it until a notify ends it; a
  timer still bounds each wait, and Workers settle their waits before they are terminated.
- **Long-running pods no longer recompile code over and over**. TB regions
  only take TBs that already ran often and the table of compiled code holds four entries per module,
  so code that keeps changing (V8 in the guest) no longer fills it; when it is full the engine evicts
  an eighth at a time and keeps what ran since the last sweep, and evicted code warms up in the
  interpreter again before it is compiled. Helpers called from the interpreter skip libffi, and
  invalidating a block no longer flushes the jump caches. `npm install --offline express`
  (Chromium) takes about 150-170 s instead of 209 s; busybox and node workloads stay flat for
  12 min. `jitThreshold` stays 4000 (1500 is slower on every workload measured).
- **Watchers in the guest see changes on `/workspace`** (inotify: vite, nodemon, watchdog). The
  guest kernel's 9p client made a new inode for every lookup without a cache, so a watch never saw
  an event. The kernel changes: boot snapshots have to be made again.
- **A JavaScript error in the engine Worker no longer hangs the pod.** A syscall that QEMU proxies to
  the engine Worker (pipes of its event loop) and that threw left the calling thread waiting
  forever, and the guest stopped answering. It now fails with `EIO` and the engine log has the
  error and its stack; the engine Worker also logs uncaught errors and a main loop that stops for
  3 s.
- **Page writes are on storage when `writeFile` resolves** (v0.1.0 known issue "unflushed
  writes"): the guest fsyncs the file and its directory (agents with `fs-sync`), `/workspace`
  syncs, `{ durable: false }` opts out; `pod.fs.sync()` is a barrier after such writes. On the
  data disk that costs about 37 ms per file under emulation (1000 files of 1 KiB, Chromium: 48 s
  durable, 11.5 s with `durable: false`, 14 s with `durable: false` and one `sync()` at the
  end), so write many files with `durable: false`, then `sync()` once; `importTar` does
  (1000 files in 34 s instead of 65). `/workspace` writes are cheap either way (1000 files in
  1.3 s). The page flushes the guest and the FS Worker on `pagehide` and when hidden, and
  `pod.dispose()` returns once the FS Worker has flushed.
- **Page changes to `/workspace` reach the guest reliably**: they are replayed in the guest
  (inotify) without racing its own writes, a spawn waits for the replays of earlier page writes,
  `node_modules` stays on the guest's data disk (`localPaths`), and `writeFile` no longer fails
  with ENOENT while a replay runs.
- **Connections the guest resets no longer leak in the net Worker**: a reset relay stream (and an
  exchange or WebSocket finished early) is released with its connection; the stack's `streams`
  gauge stayed above zero after Firefox soaks.
- **HTTPS clients in the guest start faster**: OpenSSL-based clients (busybox wget, `openssl`,
  Python's `ssl`) load the Pod CA alone and look up public roots in `/etc/webpod/certs`, by hash,
  instead of parsing the whole bundle at each start (wget https 2.4 s → 0.95 s under emulation).
  Tools that only take a bundle file (`CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`,...) keep the full
  one (`docs/deploy.md`, "Guest networking").

### Security

- **Relay**: WebSocket messages and frames are capped at 128 KiB before a client authenticates
  (tungstenite's 64 MiB default let any connection make the relay buffer that much), the handshake
  must finish within `hello_timeout`, and a stream's tenant slot is released only once.

### Added

- **Previews on an origin of their own (optional)**: `pod.net.expose(port, { relay })` and the
  vite plugin's `previewOrigin` run previews on a separate origin, served by the SDK's relay page
  and that origin's preview service worker, so the guest's pages cannot reach the app's DOM, pods,
  tokens or storage (v0.1.0's known issue "Previews run on the app's origin"). `{id}` in the
  relay URL gives each preview (pod and port) an origin of its own; `<PodPreview>` sandboxes such
  frames. Without `relay` / `previewOrigin` previews work as in 0.1.0. `docs/deploy.md`,
  "Previews and isolation", covers hosting a preview origin (`deploy/webpodsandbox-top` hosts
  them on `webpodsandbox.top`); `examples/mini-ide` uses one under `vite dev`.
- **A pod's other tabs share its `/workspace`**: the tab holding it serves it to the others over a
  `BroadcastChannel` (each its own 9P session, live changes both ways) and the next tab takes it
  over when the holder closes (`docs/design/workspace-fs.md` §4; `workspace.shareTabs: false` to
  keep phase 1's in-memory copy).

### Known issues

- **A first boot from a boot snapshot with `/workspace` takes about 0.5 s longer** (iOS 18.6:
  1.1 → 2.0 s to the agent; iOS 26: 1.2 → 1.7 s): keeping `node_modules` on the data disk
  (`localPaths`) binds it with a few busybox commands before `Pod.boot()` resolves, each slow on
  a guest whose JIT is still cold. Pods without `/workspace` are not affected. 0.1.2 moves this
  into the agent (one round trip, no commands).
- **Safari and iOS: memory grows with `pod.fetch()` calls** (as in 0.1.0): WebKit keeps about
  10 KB per `pod.fetch()` until the pod is disposed (iOS 26 Simulator: +35 MB a minute at about 55
  requests a second, released after `dispose()`; Safari's content process reached 2.8 GB in a
  60 min soak). Guest egress (bulk transfers, many short connections) does not grow. Fixed in
  0.1.2.

## v0.1.0 (2026-11-30)

The first release: Linux pods in a browser tab, from the npm packages, a GPL engine distributed
separately and prebuilt images. The engine is the build the release gate tested (wasm `7855faea…`),
with `engine-worker.js` defaulting `jitThreshold` to 4000.

### What is in it

- **Pods in the page**: an x86-64 Linux guest on QEMU-Wasm (TCG with a wasm JIT), booted by
  `Pod.boot()` (`@webpodjs/sdk`): `spawn` with or without a PTY, `exec`, `pod.fs` over the guest
  agent, `exportTar` / `importTar`, snapshots (`pod.snapshot()`, export and import, restore).
- **Images**: `base` (Alpine 3.24), `node` (Node.js 22, npm, yarn, pnpm via corepack), `python`
  (Python 3.12, pip). EROFS root disks loaded lazily by HTTP Range, verified chunk by chunk, cached
  in OPFS; `webpod-build` turns any OCI image into one (`images/README.md`).
- **Boot snapshots**: each image ships one for the release's engine, so a pod's first boot resumes
  it instead of booting Linux (`node`: a ready pod in 3.4 to 3.7 s in headless Chromium in the
  release smoke test; `base`: about 1 s to the agent on iOS Simulators).
- **Storage**: the data disk and caches in the origin's OPFS (IndexedDB where OPFS does not work),
  stored in chunks so the quota follows what the guest wrote; a shared `/workspace` (9P) the page
  reads and writes directly.
- **Networking**: guest HTTP(S) through the browser's `fetch()` with TLS interception by a per-pod
  CA the guest trusts, WebSockets, npm and PyPI without a proxy; a CORS proxy and an L4 relay
  for everything else, self-hosted (TCP and UDP) or on Cloudflare (`edge/cloudflare`, TCP only); routes and
  allow lists; a page LAN between pods; previews of guest servers in an iframe (`pod.net.expose`,
  HMR WebSockets included), `pod.fetch`, `pod.net.connect`.
- **Dev kit**: `@webpodjs/vite-plugin` (isolation headers, assets, `bootPod()`, a dev relay token
  signer) and `@webpodjs/react` (`PodProvider`, `PodTerminal`, `PodPreview`, `PodFileTree`,
  `useProcess`); examples `examples/mini-ide` and `examples/agent-sandbox`.

### Packages and assets

npm: `@webpodjs/sdk`, `@webpodjs/react`, `@webpodjs/vite-plugin`, `@webpodjs/fs-worker`,
`@webpodjs/net-worker`, `@webpodjs/abi` (Apache-2.0; the `@webpod` scope on npm belongs to another
project). Release assets: `webpod-engine-qemu-wasm-0.1.0.tar.zst`
(GPL-2.0), `webpod-image-{base,node,python}-0.1.0.tar.zst`, the npm tarballs, `release.json`,
`SHA256SUMS` (`docs/deploy.md`, "Release assets").

| Asset | Size |
|---|---|
| engine | 11.8 MB |
| image `base` (8.4 MiB root) | 14.6 MB |
| image `node` (167 MiB root, 60 MB packed for transport) | 130 MB |
| image `python` (51.6 MiB root) | 39 MB |

### Tested on

Linux, Playwright headless: Chromium 159, Firefox 159, WebKit 27.2 (end-to-end suite: 122 passed,
4 skipped). Safari 27.2 on macOS and iOS 18.6 / 26.0 in the Simulator: cold boot (1.7 to 2.4 s to a
shell), warm resume from a memory snapshot (0.5 to 0.7 s), first visit from a boot snapshot (0.9 to
1.2 s to the agent), guest networking, two pods on a page LAN. Details:.

### Known issues

- **Previews run on the app's origin.** `pod.net.expose` URLs and `<PodPreview>` are served by the
  preview service worker under the app's own origin, in an iframe without `sandbox`. A page the
  guest serves therefore runs with the app's privileges: it can script the app through
  `window.parent`, use its pods and tokens, and read or write its cookies, localStorage, IndexedDB
  and OPFS (which holds each pod's interception CA key). Do not preview untrusted code on an origin
  that holds anything sensitive; until previews get an origin of their own, deploy apps that preview
  untrusted code on a dedicated origin (`docs/deploy.md`, "Previews and isolation").
- **Guest egress is not filtered by destination.** The guest's HTTP and WebSocket traffic goes
  through the page's `fetch()` and `WebSocket`, so it can reach the app's own origin (readable,
  without cookies), `localhost` and the user's local network, with the app's `Origin`. For untrusted
  code use `mode: "none"` with explicit routes (`docs/deploy.md`, "Guest networking").
- **Long-running pods recompile code.** When the JIT cache is full, the engine evicts half of it
  and evicted code is compiled again when it next runs, so long varied workloads slow down over
  time. v0.1.0's engine compiles less eagerly (`jitThreshold` 4000 instead of 1500): busybox
  workloads stay flat for about 12 min in Chromium and Firefox, node workloads recompile about a
  fifth as much as before, but a node pod still spends about 4 % of its time compiling and
  `npm --version; npx --version; node --version` take 36 to 49 s together. Firefox limits
  executable memory per content process: no warning in a 12 min node workload with this engine;
  if it runs out, the engine falls back to smaller modules.
- **iOS 26: guest egress through `fetch()` gets slower in long sessions** (about +35 ms per round
  of a connection-churn soak, 0.5 s to 4.8 s in 15 min); inbound (`pod.fetch`, previews) stays
  flat, and iOS 18.6 is flat. Not yet understood.
- **Not yet verified on real devices**: DNS with fake IPs and HTTPS interception (the pod CA) were
  tested in desktop browsers only; iOS was tested in the Simulator.
- **Guest programs start slowly** under emulation (Chromium, Linux, 4 vCPUs): `node -e` takes
  about 8 to 9 s, and the first `fetch()` in a node process about 20 s more (later ones on the
  same connection 1 to 2 s); plan timeouts for that.
- **Writes reach the data disk when the guest flushes them**, every few seconds (ext4). A file
  written with `pod.fs.writeFile` (or in the guest) just before the page reloads or closes can be
  lost; run `sync` in the pod (`pod.exec("sync", [])`) after writes that must survive.
- **Safari and WebKit run the guest much slower** than Chromium and Firefox, and Safari freezes a
  background tab's JavaScript after about 7 s: the pod pauses until the tab is visible again.
- **Boot snapshots are bound to one engine build** and to bootPod's default configuration (1 GiB,
  2 GiB data disk, `/workspace`, networking). Anything else boots cold, which works but takes
  about 20 s; a data disk smaller than the snapshot's is reported as an `EIO` from the restore
  before the cold boot.
- Requests from the guest carry the browser's `User-Agent`, not the guest tool's, unless they go
  through the CORS proxy (`docs/deploy.md`, "Guest networking").
