# WebPod 0.3.2: release notes

> DRAFT: the GitHub release's summary and its known issues, against 0.3.1; everything is in
> `CHANGELOG.md`'s "v0.3.2" section (`scripts/release/changelog.mjs`). [TODO] marks what is not in develop yet (> B, heath's waitGC fix, the cpython launcher's `PYTHON_BASIC_REPL`) or needs the release's numbers.
> Pods of 0.3.1 open on 0.3.2 and back: no format changed (going back, host processes' npm finds none of the
> packuments 0.3.2 kept as zstd, and fetches them again).

## Highlights

- **Safari and iOS no longer fill the disk with copies of the pod's files**: WebKit's `createWritable` leaves a copy
  of every file it writes in the browser's temporary directory, and the FS Worker wrote each new workspace file, image
  chunk and snapshot chunk with it (0.3.1's known issue: 39 GB on the team's Mac after four days of gates, 18 GB in its
  iOS 26 Simulator). On Safari and iOS every file now goes through a sync access handle, which leaves none: an npm
  install in a pod left 795 copies (108 MB) on 0.3.1, none now; writing nuxt's 13,236 files takes 308 ms instead of
  509 on Safari, 442 instead of 741 on iOS.
- **Python's REPL in a terminal**: `python` (`@webpodjs/tool-pyodide` 314.0.8-wp.2) and `python3.15`
  (`@webpodjs/tool-cpython`) start CPython's REPL, Ctrl-C is a KeyboardInterrupt there (at `>>>`, in `input()`, in
  `time.sleep` or a child process) and the shell goes on after Ctrl-D (0.3.1's known issue); a terminal's processes
  get `TERM`, and a prompt no longer comes before the result of the line before it.
- **npm's cache in host processes is a fifth of what it was**: its packuments are kept as zstd in every browser (0.3.1:
  gzipped on WebKit only, where pako's gzip took seconds): nuxt's install leaves 140 MB of cache instead of 626 in
  Chromium and Firefox (166 in WebKit), and its cold install in WebKit takes 58.2 s and 55.5 s instead of 64.8 and
  60.7 (Chromium and Firefox as before); zlib's deflate is zlib's own as wasm, 2.3 times pako's speed.
- **Faster host processes**: npm scripts' `sh -c` glue (`tsc -b && vite build`, `NODE_ENV=production webpack`) runs on
  the host (create-vite's react-ts build 2.86 s instead of 3.49 in Chromium, 3.17 instead of 3.79 in WebKit); reads,
  readlinks and closes take fewer round trips (a pnpm 12 install 4.7 s instead of 5.4 in Chromium); pnpm 12's wasm is
  compiled once a page (`pnpm --version` 0.81 s instead of 1.39 in WebKit). [TODO: pnpm's install, its wasm
  threads' messages and WASI calls: nuxt's install from its store 27.2 s to 22.3 s in Chromium; the three browsers'.]
- **WebKit's quota on Linux** (Playwright's WebKit, GNOME Web: 1 GB): a new file still open when the workspace syncs
  is charged its size (gatsby's install 804 to 874 MB instead of 920 to 1000, and it no longer fails at the limit);
  the image chunk cache gives way to the pod's files when the quota is full, in every browser.
- **A pod in two tabs**: the other tab's guest goes on when the holder closes while it uses `/workspace`, and gets no
  EBADF after it takes the workspace over.
- **WebKit: a killed wasm tool that computes stops** within 10 ms (0.3.1's known issue: it kept a CPU core until the
  page was closed).

## Fixed

- **Safari and iOS: no copy of each new file left in the browser's temporary directory**. Where
  `navigator.storage.estimate()` reports a quota of 2 GiB or more as the FS Worker starts (Safari 82 GB, iOS 41 GB, a
  tenth of it in a frame of another site, growing with the usage), new workspace files, image chunks and snapshot
  chunks go through a sync access handle, and the net Worker's pod CA too: WebKit measures the origin's files before
  it refuses a request, so the MiB a file it grants such handles is no limit there (100,000 new files in a frame of
  another site on Safari, 60,000 on iOS: no error). `estimate()` then counts those grants while the page lives (an npm
  install in a pod: +414 MB of it, +91 on 0.3.1; not of the disk), and a full estimate is no longer taken for a full
  origin there. Playwright's WebKit on Linux (1000 MiB) writes them with `createWritable` as before (below).
- **Python's REPL**: `python`'s fds were never terminals (Pyodide's runtime asked node:fs, which has no
  isatty), and a host process's children had pipes where their parent had the terminal (`python3.15` is its
  launcher's child), so neither started its REPL: they read their input to Ctrl-D as a script. Pyodide's waits
  (`time.sleep`, a child, a socket, a server, `asyncio.run`) end with a KeyboardInterrupt at Ctrl-C, as CPython's
  blocking calls do, and a read of stdin with EINTR (host processes' signal word, below); `python3.15`'s launcher passes
  its signals to it. A program's `SIG_IGN` is honoured.
- **A host process's stdout and stderr on one terminal keep their order**: python's `>>>`
  (stderr) came before the result of the line before it (stdout), `node x 2>&1`'s lines out of order.
- **WebKit: a new file still open when the workspace syncs is charged its size**: it got its object at the sync
  (every second) with its bytes so far, the rest through a sync access handle, which WebKit charges the next power of
  two above the file's last byte (16 MiB + 4 KiB across a sync: 40 MiB of the quota, 16 now). gatsby's install in Linux
  WebKit comes to 804 and 874 MB instead of 920 to 1000 and passed 2 runs of 2 (0.3.1: 3 of 7).
- **The image chunk cache gives way to the pods' files**: an `ENOSPC` anywhere in the FS
  Worker stops new chunks for five minutes and removes cached ones (other images' first, never the 128 read last nor
  the image's boot profile), and the write that hit it is tried again; where `estimate()` tells what the disk holds,
  no chunk is cached while less than a tenth of the quota (32 to 256 MiB) is free. An `rm` makes room again.
- **A pod in two tabs**: a 9P request in flight when the holder tab went (closed or crashed) got no answer, and
  the other tab's `/workspace` waited for good; that tab's guest gets EIO for it now and goes on. A tab that takes the
  workspace over keeps its guest's fids itself (EBADF for a file looked up in the holder's last moments, 0.3.1-rc.1's
  upgrade check).
- **WebKit: a killed wasm tool that computes stops**: a WASI program's module is rewritten as it is compiled
  on WebKit (once a page) so that its loops ask the runner every 4096 iterations whether it was stopped; hot loops are
  2 to 10 % slower, `WEBPOD_WASM_STOP=0` leaves it as it is.
- **Host processes: a path with a trailing slash names a directory**, as on Linux (`existsSync(p + "/")`, glob
  libraries got the wrong answer).
- **Host processes: four differences from node**: `node -p code -- x`'s `--` in `process.argv`; SIGPIPE ended
  a node process, which node ignores; spawn's stdio of another of the parent's fds (`2>&1`'s); pnpm 12 colored what it
  wrote into a pipe or a file.
- **A chmod or chown in the workspace is a change**: host processes and the page's watchers saw none.
- [TODO: `rm -rf node_modules` in the guest (nuxt's: about 190 s in Chromium and WebKit, 250 in Firefox).]
- [TODO heath's waitGC fix.]

## Changed

- **Host processes' npm keeps its packuments as zstd, in every browser**, under cache keys of their own; 0.3.1's
  gzipped entries are still read. `WEBPOD_NPM_PACKUMENT_GZIP=0` keeps them as npm does.
- **Host processes: zlib's deflate is zlib 1.3.1's, as wasm**, with its inflate (`zlib.deflate*`, `gzip*` and
  their streams: 135 MB/s instead of 58 at level 1 in V8).
- **Host processes: a child's stdio of a file stays on the host**: `spawn` and `spawnSync` with `stdio` of a
  file's fd (`fs.openSync("out.log", "a")`, `/dev/null`'s) fell back to the guest; the parent writes the file now, and
  a detached child (node's docs' long-running process) goes on writing it once its parent is gone: 1.7 to 2.0 s on the
  host for that case, 30 to 45 s by the guest's node.
- **Host processes: npm scripts' `sh -c` runs on the host** when it is commands joined by `&&`, `||` and `;`
  with assignments, `$VAR`s, `cd`, `export`, `echo` and redirections, as busybox ash does it; anything else (pipes,
  `$()`, globs, `if`) in the guest's sh as before. `WEBPOD_HOST_SH=0`: all in the guest.
- **Host processes: fewer round trips for a file's reads, readlinks and closes**, and **pnpm 12's wasm compiled
  once a page**.
- **WebKit: a new file past 16 MiB goes to its object in a few writes**, not one `Blob`, whose copy WebKit's
  network process keeps a while (a 64 MiB file: 233 MB more of it on Linux in one write, 138 in four). Safari and iOS
  write such files through a sync access handle now (above).
- **The net Worker wakes for less**: 3 to 8.5 % less time for 155 MB through 16 sockets of a host process.
- [TODO: pnpm on the host: a light thread's messages straight to its Worker's listeners; @pnpm/wasm's threads read
  their clocks, take random bytes and yield themselves.]
- [TODO B: npm's cold install's CPU on WebKit.]

## Added

- **Host processes: the signal word**: `globalThis[Symbol.for("webpod.host")].useSignals()` gives a host node
  process an `Int32Array(2)` on shared memory that whoever delivers it a signal it handles writes first, and from then
  on a read of stdin that waits ends with `EINTR` at such a signal (Pyodide's interrupt buffer: its `python` takes
  Ctrl-C at `>>>`, in `input()` and in a computation). Without the call nothing changes. `docs/host-exec.md`, "The
  signal word".
- **Host processes: a child has its parent's terminal** at the fds 0 to 2 it inherits: `isTTY`, its size and
  resizes, a WASI program's `isatty`, raw mode.
- **SDK: a pty's `TERM`**: `pod.spawn` with `pty` sets `TERM=xterm-256color` unless `env` has one.

## Tool packages

| Package | Version | |
|---|---|---|
| `@webpodjs/tool-pyodide` | 314.0.8-wp.2 | the REPL on a terminal, Ctrl-C in it |
| [TODO `@webpodjs/tool-cpython`] | [3.15.2-wp.3?] | [its launcher's `PYTHON_BASIC_REPL`, if it is a new package] |

`python` on a terminal is CPython's line REPL (3.13's PyREPL needs a terminal in raw mode). Ctrl-C while a statement
waits (`time.sleep`, a child process, a socket, a server, `asyncio.run`) is a KeyboardInterrupt out of that wait; at
`>>>`, in `input()` and in a computation (`while True: pass`) it needs this release's host mode (the signal word):
with 0.3.1's, a ^C there shows as `^C` only. Waits of Pyodide's own (`pyodide.http.pyfetch`) print the
KeyboardInterrupt and go on.

The other packages are 0.3.1's. `docs/tools.md`.

## Known issues

- **WebKit on Linux can hang under a very large JavaScript heap**: at the kernel's `vm.max_map_count` (65530
  by default) WebKit's allocator retries a failing `madvise()` forever and the page stops answering (`gatsby build` in
  host mode, at about 8 GB). `sudo sysctl -w vm.max_map_count=1048576` avoids it; Safari is not affected.
- **WebKit: a big project's build in host mode takes about 4.7 GB** of the page's process (`gatsby build`, Linux
  WebKit: 4.3 to 5.1 GB; Chromium 2.6), which WebKit ends past 7 GB + 1 GB on machines with up to 16 GB.
- **Linux WebKit still leaves a copy of each new file in `/tmp`** (Playwright's WebKit, GNOME Web: with their quota
  of 1 GB the FS Worker keeps `createWritable`, which WebKit charges a file's size): as much as was written, until
  `/tmp` is cleaned or the machine restarts. Deleting `/tmp/FileSystemWritableStream-*` while no
  WebPod page is open gives the room back. A WebKit bug.
- **Storage quotas**: on Safari and iOS `navigator.storage.estimate()` counts a MiB or more for each file written
  since WebKit last measured, GB while the page lives (not what the files hold, nor a limit). In Linux WebKit an
  install can still come close to the 1 GB (electron-vite's template: 983 to 992 MB after it). [TODO: gatsby's with the
  release's assets.]
- **python3.15's REPL**: a computation that makes no system call (`while True: pass`) does not see Ctrl-C (wasix-lite
  delivers signals at them), and [TODO: unless the launcher sets `PYTHON_BASIC_REPL`] each start prints CPython's
  `warning: can't use pyrepl: No module named 'termios'`.
- [TODO: `rm -rf` of a big `node_modules` in the guest's shell takes minutes (nuxt's: about 190 s), if not fixed.]
- **`corepack enable` runs in the guest** (about 20 s), as it writes the image's `/usr/local/bin`.
- **Turbopack does not run on the host** (webpack does); **SolidStart's first page on Firefox** answers 503 while
  nitro starts; **host processes**: no UDP beyond the pod's loopback, no TLS over a stream that is not a socket, nx in
  its WebAssembly mode; **tool packages**: DuckDB runs one thread, PostgreSQL is PGlite (one backend), PHP has no
  Fibers. As in 0.3.0 (`docs/release-notes-0.3.0.md`).
